/**
 * @fileoverview IMF SDMX 3.0 REST API service — fetches dataflows, data structures,
 * and observations from api.imf.org. Implements caching via ctx.state and retry,
 * with every upstream read of one call — retries included — drawing on one
 * shared time budget (`CALL_BUDGET_MS`) that settles the call before an MCP
 * client's default 60-second timeout.
 * A flow's own name, version, agency, and description survive a shared DSD;
 * series attributes are decoded per series and keyed by series key, so a
 * multi-series key does not collapse to one record, and unit / scale / decimals
 * are located across every id the portal spells them with rather than one each
 * on the series row and the matching dimension group. Unit and scale can
 * also come from agreeing observation cells. A group the portal ships empty because the key
 * combines codes with `+` on a dimension that group is declared against is
 * recovered by one attributes-only request for the same series under a wildcard
 * key, which is the shape that makes the portal emit the group values, and a
 * recovery that fails is reported with the concepts it left null. A reference
 * (base) period is read from the series row and from each observation, each
 * scope on its own; the SDMX 2.1 availability constraint is parsed for no-data enrichment, listing
 * a dimension's codes up to AVAILABILITY_CODE_CAP alongside the pre-cap total, with its
 * half-open time coverage reported as the first and last days with data. Observations
 * are returned in the order of the dates their periods span.
 * @module services/imf-sdmx/imf-sdmx-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  requestCancelled,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { BoundedCache, fetchWithTimeout, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { normalizeHierarchy, normalizeHierarchyParents } from './imf-hierarchy.js';
import { indicatorIndex } from './indicator-index.js';
import { observationMeasures } from './observation-measures.js';
import {
  decodeReleaseMetadata,
  METHODOLOGY_NOTES,
  readLocalizedNote,
  releaseAttributeList,
  type StructureAttributes,
} from './release-metadata.js';
import { codeDefinition, conventionKeys, structureReference } from './structure-reference.js';
import { constraintTimeRange, portalTimeFilter, sortByPeriod } from './time-period.js';
import type {
  ArtefactRef,
  AvailabilityDimension,
  AvailabilityResult,
  CodelistEntry,
  Dataflow,
  DataflowAvailabilityResult,
  DataflowMiss,
  DataflowRef,
  DataflowStructure,
  DataQueryResult,
  Dimension,
  GroupedSeriesAttribute,
  Observation,
  SdmxAttributeDef,
  SdmxConcept,
  SdmxDataResponse,
  SdmxStructure,
  SdmxStructureResponse,
  SeriesAttributes,
  UnresolvedGroupAttributes,
} from './types.js';
import {
  isWeoDataflow,
  readLiteralText,
  sparseWeoFields,
  WEO_GROUP_ATTRIBUTES,
  type WeoGroupAttribute,
} from './weo-attributes.js';

const DATAFLOWS_CACHE_TTL = 3600; // 1 hour
const DSD_CACHE_TTL = 86_400; // 24 hours
const DATAFLOW_AVAILABILITY_CACHE_TTL = 3600; // 1 hour
/** Cap on one availability-constraint request, inside the call's budget. */
const AVAILABILITY_TIMEOUT_MS = 10_000;

/**
 * One tool call's budget for upstream requests, shared by every read it chains —
 * the catalog, the structure and its fallback, the data request and the bare one
 * after a refused attribute list, the dimension-group probe, the latest-N re-fetch, and the availability lookups —
 * and by every retry and backoff inside them. MCP SDK clients abandon a request
 * after 60 s by default, and four 30 s attempts of one read outlast that, so a
 * failure the server would have classified reached the caller as a client-side
 * timeout. 45 s leaves 15 s to decode, stage, and format the response: the
 * heaviest calls measured (CPI `*.CPI._T.IX.M`, 7.3 MB; IRFCL `*.*.*.D`,
 * 3.8 MB) spend 8–11 s upstream and 1–2 s after it, and no single request can
 * succeed past its own 30 s timeout anyway. Not configurable: the 60 s it guards
 * is the client's, which the server cannot see.
 */
export const CALL_BUDGET_MS = 45_000;

/**
 * The expiry of a call's budget, in the one shape `withRetry` gives its own
 * deadline expiry, so every path recognizes both alike: thrown when a read
 * starts with nothing left, before any request is sent.
 */
function callBudgetSpent(): McpError {
  return timeout(`No time is left of the ${CALL_BUDGET_MS / 1000}-second budget for one call.`, {
    reason: 'retry_deadline_exceeded',
    deadlineMs: CALL_BUDGET_MS,
    retryAttempts: 0,
  });
}

/**
 * Most codes a dimension may list in an availability constraint — a message-size
 * bound, since WEO's COUNTRY carries 210 codes with data and INDICATOR 145.
 * `count` always carries the pre-cap total so the formatter can say how many of
 * how many it is showing; an unannotated slice is what let a caller read its own
 * valid code as uncovered.
 */
const AVAILABILITY_CODE_CAP = 20;

/**
 * An availability constraint's `series_count` annotation, or undefined when the
 * body carries none. Every constraint the portal publishes has one, 0 for a code
 * or a dataflow without data, so a body without it establishes no coverage.
 */
function constraintSeriesCount(xml: string): number | undefined {
  // Only this annotation's own title counts: one without a number must not take the next one's.
  const [, rest = ''] = xml.split('id="series_count"', 2);
  const [annotation = ''] = rest.split(/\/>|<\/com:Annotation>/, 1);
  const count = /<com:AnnotationTitle>(\d+)<\/com:AnnotationTitle>/i.exec(annotation)?.[1];
  return count === undefined ? undefined : Number.parseInt(count, 10);
}

/**
 * An availability constraint's time coverage, read from its `time_period_start`
 * and `time_period_end` annotations (the cube region carries no TimeRange) as
 * the first and last days with data — see constraintTimeRange().
 */
function constraintCoverage(
  xml: string,
): Pick<AvailabilityResult, 'time_period_start' | 'time_period_end'> {
  return constraintTimeRange(
    /id="time_period_start"[^>]*>[\s\S]*?<com:AnnotationTitle>([^<]+)<\/com:AnnotationTitle>/i
      .exec(xml)?.[1]
      ?.trim(),
    /id="time_period_end"[^>]*>[\s\S]*?<com:AnnotationTitle>([^<]+)<\/com:AnnotationTitle>/i
      .exec(xml)?.[1]
      ?.trim(),
  );
}

/**
 * Client-facing text for a failed dataflow-list fetch. Deliberately says nothing
 * about the upstream URL or its response body: `IMF_BASE_URL` is configurable, so
 * the resolved endpoint can name a private mirror or proxy, and the framework's
 * raw fetch error carries both (message → origin + path, `data.body` → up to 500
 * bytes of the upstream response). Wording avoids "not found" so callers that
 * branch on that substring don't misclassify an availability failure.
 */
const DATAFLOW_LIST_UNAVAILABLE_MESSAGE =
  'IMF dataflow catalog is unavailable — the upstream SDMX structure endpoint did not return a usable response.';
const DATAFLOW_LIST_RECOVERY_HINT =
  'Retry in a few moments. The IMF SDMX 3.0 portal is intermittently unavailable; if it keeps failing the upstream service is down.';

/**
 * Recovery for a `dataflow_not_found` whose message already names the agency and
 * version the id exists under and how to reach it, so it adds what the message
 * does not say rather than repeating it.
 */
const DATAFLOW_ELSEWHERE_HINT =
  'The dataflow_id itself is right, so keep it. imf_list_databases with filter set to the id lists every agency and version it is published under.';

/**
 * Statuses that refuse a request for the length of its request line. The IMF
 * portal's IIS front end answers an over-long data URL with HTTP 400 and its
 * "Bad Request - Invalid URL" page (encoded key of 1,531 characters refused,
 * 1,524 accepted, measured 2026-10-16); 414 and 431 are how a proxy or mirror in
 * front of it says the same.
 */
const URL_TOO_LONG_STATUSES = new Set([414, 431]);

/** Both observation and coverage URLs carry the key in the path. */
function refusedKeyUrl(status: number | undefined, body: unknown): McpError | undefined {
  if (
    status !== undefined &&
    (URL_TOO_LONG_STATUSES.has(status) ||
      (status === 400 && /Invalid URL/i.test(String(body ?? ''))))
  ) {
    return new McpError(
      JsonRpcErrorCode.InvalidParams,
      `The IMF portal refused the data request because its URL is too long (HTTP ${status}).`,
      { reason: 'key_too_long', status, retryable: false },
    );
  }
  return;
}

/** Largest `lastNObservations` the portal accepts: 2^31 − 1 draws an HTTP 403 page, and 2^32 + 1 an HTTP 400. */
const MAX_PORTAL_LAST_N = 2_147_483_646;

/** Codes a data request fails with when a later attempt or call can succeed. */
const TRANSIENT_DATA_CODES = new Set([
  JsonRpcErrorCode.ServiceUnavailable,
  JsonRpcErrorCode.Timeout,
  JsonRpcErrorCode.RateLimited,
]);

/**
 * The client-facing error for a failed data request. `fetchWithTimeout` names
 * the request's origin in its message and carries up to 500 bytes of the
 * upstream page in `data.body`/`data.responseBody`; `IMF_BASE_URL` is
 * configurable, so neither leaves the server (the full failure is already
 * logged where it happened).
 *
 * Every failure a later call can get past carries a declared reason, one per
 * code: HTTP 429 is `rate_limited` (`RateLimited`, with the portal's
 * `Retry-After` when it sent one), and a 5xx, an unreachable portal, a timed-out
 * attempt, an unusable body, or a spent call budget is `data_unavailable`
 * (`ServiceUnavailable` — a timeout included, since retrying is the same
 * remedy). A refusal of the URL's length becomes `key_too_long`. Any other
 * status — a 401/403/404 reachable only through a misrouted `IMF_BASE_URL`, or
 * a 501 — keeps its code and status with no reason. Retry attempts carry over
 * from `withRetry`'s exhausted error. A caller's cancellation outranks all of
 * it.
 */
function dataRequestFailure(err: unknown, signal: AbortSignal | undefined): McpError {
  if (signal?.aborted) return requestCancelled('IMF data request was cancelled.');
  const data = err instanceof McpError ? (err.data ?? {}) : {};
  const status = data.errorSource === 'FetchHttpError' ? Number(data.status) : undefined;
  const refusal = refusedKeyUrl(status, data.body);
  if (refusal) return refusal;

  const detail = {
    ...(status !== undefined ? { status } : {}),
    ...(data.retryAfter !== undefined ? { retryAfter: data.retryAfter } : {}),
    ...(data.retryAttempts !== undefined ? { retryAttempts: data.retryAttempts } : {}),
  };
  const message =
    data.reason === 'retry_deadline_exceeded'
      ? `IMF data request did not finish within the ${CALL_BUDGET_MS / 1000}-second budget for one call.`
      : status !== undefined
        ? `IMF data request failed with HTTP ${status}.`
        : data.errorSource === 'FetchTimeout' || data.errorSource === 'FetchSignalTimeout'
          ? 'IMF data request timed out.'
          : data.errorSource === 'FetchNetworkError' ||
              data.errorSource === 'FetchNetworkErrorWrapper'
            ? 'IMF data request failed: the portal could not be reached.'
            : err instanceof McpError
              ? err.message
              : 'IMF data request failed before a response arrived.';

  // A raw rejection is a failure no response explains, so it is retried like one.
  const code = err instanceof McpError ? err.code : JsonRpcErrorCode.ServiceUnavailable;
  if (!TRANSIENT_DATA_CODES.has(code) || data.retryable === false) {
    return new McpError(code, message, {
      ...detail,
      ...(data.retryable !== undefined ? { retryable: data.retryable } : {}),
    });
  }
  if (code === JsonRpcErrorCode.RateLimited) {
    return new McpError(JsonRpcErrorCode.RateLimited, message, {
      reason: 'rate_limited',
      retryable: true,
      ...detail,
    });
  }
  return new McpError(JsonRpcErrorCode.ServiceUnavailable, message, {
    reason: 'data_unavailable',
    retryable: true,
    ...detail,
  });
}

/**
 * The series-attribute ids that carry unit, scale, and precision, per decoded
 * attribute and in precedence order.
 *
 * The portal does not name these attributes uniformly. A sweep of every
 * dataflow's DSD attribute list (222 dataflows over 214 distinct structures)
 * found exactly seven series-attached spellings across the three concepts: the
 * IMF-authored structures use `UNIT` / `SCALE` / `DECIMALS_DISPLAYED`, while
 * three externally-authored or one-off structures name the same facts with the
 * SDMX-standard ids or a variant — `NA_MAIN` (ESTAT) uses `UNIT_MULT` and
 * `DECIMALS`, `SDG` (IAEG-SDGs) uses `UNIT_MEASURE`, and `PCPS` uses the
 * singular `DECIMAL_DISPLAYED`. Matching one id per attribute reported `null`
 * for every series on those flows even though the payload carried the values.
 *
 * `PRECISION` and the observation-attached `UNIT_MULT` are deliberately absent:
 * both attach to the observation, not the series, so they never appear in the
 * series attribute list this index is taken against.
 *
 * Order is the tie-break, IMF-specific spelling first. No dataflow in the
 * catalog declares two spellings of one concept, so the tie-break does not fire
 * today; it exists so one that later does resolves the same way on every
 * request rather than by whichever id the payload happens to list first.
 */
const SERIES_ATTRIBUTE_ALIASES = {
  unit: ['UNIT', 'UNIT_MEASURE'],
  scale: ['SCALE', 'UNIT_MULT'],
  decimals: ['DECIMALS_DISPLAYED', 'DECIMALS', 'DECIMAL_DISPLAYED'],
  country_methodology_notes: [METHODOLOGY_NOTES],
  ...WEO_GROUP_ATTRIBUTES,
} as const satisfies Record<GroupedSeriesAttribute, readonly string[]>;

/**
 * The series-attribute ids that carry a series' reference (base) period, in
 * precedence order — located by concept, the way unit, scale, and precision
 * are.
 *
 * `CPI` names it `COMMON_REFERENCE_PERIOD`; `PPI`, `PI`, `PI_WCA`, `ITG`, and
 * `LS` name it `REFERENCE_PERIOD`; `QNEA` and `ANEA` name it
 * `REFERENCE_PERIOD_REPORTED`. No dataflow declares two of them on the series
 * row, so the order only fixes how one that later does resolves.
 *
 * It is read from the series row alone. `CTOT` declares `REFERENCE_PERIOD` at
 * dimension-group level and publishes no value for it, so the concept stays out
 * of the group lookup and of the suppressed-group probe, which could only
 * spend a request recovering nothing.
 */
const REFERENCE_PERIOD_SERIES_ALIASES = [
  'COMMON_REFERENCE_PERIOD',
  'REFERENCE_PERIOD',
  'REFERENCE_PERIOD_REPORTED',
] as const;

/**
 * The observation-attribute id that carries one observation's own reference
 * period. `CPI` and `GS_LEPM` publish it there, where it can vary within a
 * series whose series-level value reads `Multiple`.
 */
const REFERENCE_PERIOD_OBSERVATION_ID = 'REFERENCE_PERIOD';

/**
 * Ids the portal publishes an observation's status flag under, in the order they are
 * read. No dataflow declares both. `CONF_STATUS` and `CONFIDENTIALITY_STATUS` are
 * confidentiality flags, not this status.
 */
const OBSERVATION_STATUS_ALIASES = ['STATUS', 'OBS_STATUS'] as const;

/**
 * Position of the first alias present in one of a payload's attribute
 * definition lists, or -1 when the list declares none of them. The position is
 * what indexes the positional row that list describes, so it must come from
 * the payload's own ordering rather than from the alias list.
 */
function findAttrIndex(defs: Array<{ id: string }>, aliases: readonly string[]): number {
  for (const alias of aliases) {
    const idx = defs.findIndex((def) => def.id === alias);
    if (idx >= 0) return idx;
  }
  return -1;
}

/**
 * Stands in for an attribute row the payload does not carry. `resolveAttrValue`
 * reports null for any index outside the row it is given, so an absent series
 * row and a group lookup that found nothing both resolve without a branch.
 */
const NO_ATTRIBUTE_ROW: Array<string | number | null> = [];

/**
 * Slot positions of the dimensions an attribute is declared against, ordered as
 * a dimension-group key lists them: the series dimensions, then the observation
 * dimension. `UNIT` on `WEO` is declared against `["INDICATOR"]` and so answers
 * `[1]` — the slot its group keys constrain.
 *
 * The positions are sorted because a relationship lists its dimensions in no
 * particular order — `QGDP_WCA` declares one against
 * `["TYPE_OF_TRANSFORMATION", "INDICATOR"]`, the reverse of the key order —
 * while a group key is read left to right.
 *
 * Returns undefined when the attribute is absent or declares no relationship.
 * Nothing then says which group's row describes a given series, and a guess is a
 * wrong unit rather than a missing one. A relationship naming a dimension the
 * payload does not list resolves to a position no group key can constrain, so it
 * finds no row either.
 */
function dimensionGroupSlots(
  def: SdmxAttributeDef | undefined,
  dimensionOrder: string[],
): number[] | undefined {
  const dims = def?.relationship?.dimensions;
  if (!dims || dims.length === 0) return;
  return dims.map((id) => dimensionOrder.indexOf(id)).sort((a, b) => a - b);
}

/**
 * Index `dataSets[0].dimensionGroupAttributes` so an attribute can be handed the
 * row of the one group its own declared relationship names.
 *
 * A group key carries one colon-separated slot per declared dimension, in the
 * order the series dimensions are listed with the observation dimension last.
 * The slots the group constrains hold an index into that dimension's `values`;
 * the rest are empty and match anything, so `":0::"` on WEO pins INDICATOR to
 * its first code and leaves COUNTRY, FREQUENCY, and TIME_PERIOD open. Matching a
 * series therefore means comparing the slots of the attribute's relationship
 * against the same positions of the series' own key.
 *
 * Keys are bucketed by which slots they constrain, so the lookup for one
 * attribute reads only the bucket its relationship selects. One structure can
 * declare attributes over several different dimension subsets — `FAS` files them
 * under COUNTRY, under INDICATOR, and under TYPE_OF_TRANSFORMATION — and each is
 * then answered from its own bucket, never from a row filed under a subset that
 * describes a different set of series. Bucketing also keeps the per-series cost
 * proportional to the number of concepts read rather than to the number of
 * groups, which reaches 552 on `FSIBSIS` against its 43,848 series.
 *
 * Returns undefined when the payload carries no groups, so the common case adds
 * no per-series work at all.
 */
function buildDimensionGroupLookup(
  groupAttributes: Record<string, unknown[]> | undefined,
): ((slots: number[], seriesKeyParts: string[]) => unknown[] | undefined) | undefined {
  const entries = Object.entries(groupAttributes ?? {});
  if (entries.length === 0) return;

  const buckets = new Map<string, Map<string, unknown[]>>();
  for (const [groupKey, values] of entries) {
    const slots = groupKey.split(':');
    const constrained: number[] = [];
    for (const [index, slot] of slots.entries()) {
      if (slot !== '') constrained.push(index);
    }
    const bucketId = constrained.join(',');
    let rows = buckets.get(bucketId);
    if (!rows) {
      rows = new Map();
      buckets.set(bucketId, rows);
    }
    rows.set(constrained.map((index) => slots[index]).join(':'), values);
  }

  return (slots, seriesKeyParts) =>
    // A slot past the series key belongs to the observation dimension, which a
    // series key says nothing about; projecting it as empty makes the lookup
    // miss rather than pair a series with a group it is not in.
    buckets.get(slots.join(','))?.get(slots.map((index) => seriesKeyParts[index] ?? '').join(':'));
}

/**
 * Query string that strips a data response down to the attributes it carries.
 *
 * `measures=none` drops every observation value and `attributes=series` drops
 * the observation-attached attribute rows, leaving the structure block, one
 * bare row per series, and `dataSets[0].dimensionGroupAttributes` — which is
 * the only part the group probe reads. Both are SDMX 3.0 REST parameters the
 * portal honours; an unrecognized parameter is ignored rather than rejected, so
 * the reduction was confirmed against the payload rather than assumed.
 *
 * The pair is what bounds the probe. `measures=none` alone still returns an
 * observation row per period wherever a dataflow carries observation
 * attributes, which on `PPI` is 85 KB against the 4 KB this returns.
 */
const ATTRIBUTES_ONLY_QUERY = 'attributes=series&measures=none';

/** Longest a group probe may take before it is abandoned and the query answers without it. */
const GROUP_PROBE_TIMEOUT_MS = 10_000;

/**
 * One dimension-group attribute recovered from a probe response, addressed the
 * way both responses agree on.
 *
 * A group key indexes each dimension's `values` list, and the portal does not
 * hold that list in a stable order between two differently-shaped requests for
 * the same series — `PPI` returns TYPE_OF_TRANSFORMATION as `["IX",
 * "POP_PCH_PT"]` for one key and the reverse for the other. Carrying the codes
 * rather than the indices is what keeps the recovered value on the series it
 * describes.
 */
interface GroupAttributeOverlay {
  /** Resolved value, keyed by the codes those dimensions take, joined by ':'. */
  byCodes: Map<string, string>;
  /** Ids of the dimensions the attribute is declared against, in key order. */
  dimensions: string[];
}

/** Recovered group attributes, per concept. Absent concepts were not recovered. */
type DimensionGroupOverlay = Partial<Record<GroupedSeriesAttribute, GroupAttributeOverlay>>;

/**
 * What the group probe settled to: the values it recovered, if any, or — when
 * it fired and no probe response was read — the concepts it left unrecovered.
 * A probe that answered with nothing yields neither, since that answer is the
 * fact that the dataflow publishes no value.
 */
interface GroupProbeOutcome {
  overlay?: DimensionGroupOverlay;
  unresolved?: UnresolvedGroupAttributes;
}

/** Every decoded concept, typed so a lookup over the alias table stays exhaustive. */
const SERIES_ATTRIBUTE_CONCEPTS = Object.keys(SERIES_ATTRIBUTE_ALIASES) as GroupedSeriesAttribute[];
const CODED_GROUP_CONCEPTS = ['unit', 'scale', 'decimals'] as const;

/**
 * One attribute cell as the code it carries: a coded cell is a JSON number
 * indexing the definition's `values` and resolves to that code's id, while an
 * uncoded one is the literal itself. Null when the cell is absent or null.
 */
function codeOrLiteral(
  cell: string | number | null | undefined,
  codes: SdmxAttributeDef['values'],
): string | null {
  if (cell == null) return null;
  return codes?.[Number.parseInt(String(cell), 10)]?.id ?? String(cell);
}

/** Digit count from an already-resolved attribute value, or null when it is not a number. */
function toDecimals(value: string | null): number | null {
  if (value == null) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Concepts the payload declares a dimension group for and then ships nothing in.
 *
 * A group attribute's cell is an index into its definition's `values`, so a
 * definition with no `values` cannot resolve for any series no matter which
 * group row matches. That is the shape the portal returns when a key combines
 * codes with `+` on the very dimension the group is declared against and no
 * position uses `*`: `WEO`'s `USA.NGDP_RPCH+NGDPD.A` ships the definitions
 * empty and omits `dimensionGroupAttributes` altogether, while `PPI`'s
 * `USA.PPI.POP_PCH_PT+IX.A` ships the block with the rows of other groups and
 * the same empty definition. Both reduce to one statement — declared,
 * unresolvable — so neither payload shape is matched on.
 *
 * It is a necessary condition and not a sufficient one. A dataflow that
 * declares a unit and genuinely publishes none (`CPI`, `LS`, and a long tail —
 * around a hundred of them) presents identically here, and no request of any
 * shape recovers a value for it. `plusOnGroupDimension` is what tells the two
 * apart.
 *
 * A definition without a relationship is skipped: nothing then says which slots
 * of a group key describe it, so a differently-shaped request cannot help.
 */
function suppressedGroupConcepts(structure: SdmxStructure | undefined): GroupedSeriesAttribute[] {
  const defs = structure?.attributes?.dimensionGroup ?? [];
  if (defs.length === 0) return [];
  return CODED_GROUP_CONCEPTS.filter((concept) => {
    const def = defs[findAttrIndex(defs, SERIES_ATTRIBUTE_ALIASES[concept])];
    if (!def?.relationship?.dimensions?.length) return false;
    return (def.values?.length ?? 0) === 0;
  });
}

type TextConcept = WeoGroupAttribute | 'country_methodology_notes';

/** A localized country note and a WEO series note share an id but not a relationship or encoding. */
function textPosition(defs: SdmxAttributeDef[], concept: TextConcept, dimensionIds: string[]) {
  const index = defs.findIndex((def) => {
    if (def.id !== SERIES_ATTRIBUTE_ALIASES[concept][0]) return false;
    const dims = def.relationship?.dimensions;
    return concept === 'country_methodology_notes'
      ? dims?.length === 1 && dims[0] === 'COUNTRY'
      : dims?.length === 2 && dims.includes('COUNTRY') && dims.includes('INDICATOR');
  });
  const slots = dimensionGroupSlots(defs[index], dimensionIds);
  return slots?.every((slot) => slot >= 0) ? { index, slots } : undefined;
}

function groupText(concept: TextConcept, cell: unknown) {
  return concept === 'country_methodology_notes' ? readLocalizedNote(cell) : readLiteralText(cell);
}

/** Text cells have no code list, even when present. Inspect the rows that apply. */
function suppressedTextConcepts(
  dataset: NonNullable<NonNullable<SdmxDataResponse['data']>['dataSets']>[number] | undefined,
  structure: SdmxStructure | undefined,
  key: string,
  requested: TextConcept[],
): GroupedSeriesAttribute[] {
  const defs = structure?.attributes?.dimensionGroup ?? [];
  const dimensionIds = structure?.dimensions?.series?.map(({ id }) => id) ?? [];
  const lookup = buildDimensionGroupLookup(dataset?.dimensionGroupAttributes);
  const seriesKeys = Object.keys(dataset?.series ?? {});
  return requested.filter((concept) => {
    if (!plusOnGroupDimension(key, structure, [concept])) return false;
    const position = textPosition(defs, concept, dimensionIds);
    if (!position) return false;
    const { index, slots } = position;
    return seriesKeys.some((seriesKey) => {
      const row = lookup?.(slots, seriesKey.split(':'));
      return groupText(concept, row?.[index]) === null;
    });
  });
}

/** Ids of every dimension the given suppressed groups are declared against. */
function suppressedGroupDimensions(
  structure: SdmxStructure | undefined,
  concepts: GroupedSeriesAttribute[],
): Set<string> {
  const defs = structure?.attributes?.dimensionGroup ?? [];
  return new Set(
    concepts.flatMap(
      (concept) =>
        defs[findAttrIndex(defs, SERIES_ATTRIBUTE_ALIASES[concept])]?.relationship?.dimensions ??
        [],
    ),
  );
}

/**
 * Whether the key combines codes with `+` at a position the suppressed group is
 * declared against — the one key shape that makes the portal ship a group it
 * would otherwise populate.
 *
 * This is what keeps the probe off ordinary traffic. An empty group alone does
 * not distinguish a suppressed response from the ~100 dataflows that declare a
 * unit and publish none, whose every response carries the same empty group: a
 * literal single-code key on each flow that declares one fired a probe on 35 of
 * the 65 that returned series and recovered a value on none, since their `*`
 * form ships the group empty too.
 *
 * Requiring the `+` drops no recovery, because it is the portal's own trigger.
 * Across 30 dataflows that do populate the group, a `+` on any dimension the
 * group is *not* declared against left the values intact (`WEO`'s
 * `USA+GBR.NGDP_RPCH.A` resolves normally), and a `+` on one it *is* declared
 * against emptied them every time — down to a degenerate `NGDPD+NGDPD`.
 *
 * A key whose segment count disagrees with the payload's own series dimensions
 * cannot be positioned against them, and `widenedProbeKey` could not build a
 * probe key for it either.
 */
function plusOnGroupDimension(
  key: string,
  structure: SdmxStructure | undefined,
  concepts: GroupedSeriesAttribute[],
): boolean {
  const segments = key.split('.');
  const seriesDims = structure?.dimensions?.series ?? [];
  if (segments.length !== seriesDims.length) return false;

  const groupDimensions = suppressedGroupDimensions(structure, concepts);
  return segments.some(
    (segment, index) => segment.includes('+') && groupDimensions.has(seriesDims[index]?.id ?? ''),
  );
}

/**
 * The key to probe with: the original with one position widened to `*`.
 *
 * Any `*` in the key is enough to make the portal emit the group values, so the
 * choice of position is purely a cost question — and an expensive one. Widening
 * is measured against the live portal at 6.5 KB for `WEO`'s FREQUENCY, 80 KB
 * for its INDICATOR, and 220 KB for its COUNTRY; on `GFS_BS`, COUNTRY reaches
 * 2 MB over 17 seconds. So the position is the one whose codelist is smallest —
 * the frequency dimension for two thirds of the catalogue's flows and a narrow
 * indicator or transformation dimension for the rest. Across every flow that
 * declares a dimension-group unit, the chosen codelist holds at most 34 codes,
 * which is what keeps the probe a few kilobytes rather than a few hundred.
 *
 * Dimensions the suppressed groups are declared against are excluded, since
 * widening one of those multiplies the group rows themselves rather than just
 * the series. Returns undefined when no other position has a resolved codelist
 * to size — the probe then fails before it is sent.
 */
function widenedProbeKey(
  key: string,
  dimensions: Dimension[],
  structure: SdmxStructure | undefined,
  concepts: GroupedSeriesAttribute[],
): { dimension: string; key: string } | undefined {
  const segments = key.split('.');
  if (segments.length !== dimensions.length) return;

  const groupDimensions = suppressedGroupDimensions(structure, concepts);

  let position = -1;
  let smallest = Number.POSITIVE_INFINITY;
  for (const [index, dimension] of dimensions.entries()) {
    if (groupDimensions.has(dimension.id)) continue;
    const size = dimension.codelist.length;
    if (size === 0 || size >= smallest) continue;
    smallest = size;
    position = index;
  }
  if (position < 0) return;

  return {
    dimension: dimensions[position]?.id ?? '',
    key: segments.map((segment, index) => (index === position ? '*' : segment)).join('.'),
  };
}

/**
 * Whether a catalog identifier matches a caller's, trimmed and
 * case-insensitively. An absent caller value matches anything. In the catalog
 * as of 2026-10, no two agency ids or versions differ only by case.
 */
function matchesLoosely(catalogValue: string, wanted: string | undefined): boolean {
  return wanted == null || catalogValue.toLowerCase() === wanted.trim().toLowerCase();
}

export class ImfSdmxService {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  /**
   * When each call's budget started, keyed on the call's own Context — every
   * tool and resource call gets a fresh one, so the first upstream read a call
   * makes starts its clock and every later read draws on what is left. Held
   * weakly, so an entry goes with its call.
   */
  private readonly callStartedAt = new WeakMap<Context, number>();
  /**
   * Coverage of caller-chosen keys, by request URL. Any number of keys is possible, so they
   * have a cache with a size limit of their own and stay out of `ctx.state`.
   */
  private readonly scopedCoverage = new BoundedCache<DataflowAvailabilityResult>({
    name: 'imf-scoped-coverage',
    ttlMs: DATAFLOW_AVAILABILITY_CACHE_TTL * 1000,
    maxBytes: 16 * 1024 * 1024,
  });

  constructor(_config: AppConfig, _storage: StorageService, baseUrl: string, timeoutMs: number) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
  }

  /** What is left of this call's {@link CALL_BUDGET_MS}, starting the clock on first use. */
  private remainingBudgetMs(ctx: Context): number {
    let startedAt = this.callStartedAt.get(ctx);
    if (startedAt === undefined) {
      startedAt = Date.now();
      this.callStartedAt.set(ctx, startedAt);
    }
    return Math.max(0, CALL_BUDGET_MS - (Date.now() - startedAt));
  }

  /**
   * One upstream read under `withRetry`, bounded by what is left of the call's
   * budget: that remainder is the ladder's deadline, and each attempt's timeout
   * is the per-request timeout or the remainder, whichever is shorter. A read
   * that starts with nothing left sends no request. `signal` is the caller's;
   * a cancellation on it outranks the budget and is never relabelled as one.
   */
  private readWithRetry<T>(
    ctx: Context,
    operation: string,
    signal: AbortSignal | undefined,
    read: (signal: AbortSignal, timeoutMs: number) => Promise<T>,
    maxBudgetMs = CALL_BUDGET_MS,
  ): Promise<T> {
    const deadlineMs = Math.min(this.remainingBudgetMs(ctx), maxBudgetMs);
    if (deadlineMs === 0) return Promise.reject(callBudgetSpent());
    return withRetry(
      ({ signal: attemptSignal, remainingMs }) =>
        read(attemptSignal, Math.min(this.timeoutMs, remainingMs)),
      {
        operation,
        context: ctx,
        maxRetries: 3,
        baseDelayMs: 1000,
        deadlineMs,
        ...(signal ? { signal } : {}),
      },
    );
  }

  /**
   * The timeout for a single, unretried request: its own cap, the per-request
   * timeout, or what is left of the call's budget, whichever is shortest.
   * Throws the budget's expiry when nothing is left, before a request is sent.
   */
  private singleRequestTimeoutMs(ctx: Context, capMs: number): number {
    const remaining = this.remainingBudgetMs(ctx);
    if (remaining === 0) throw callBudgetSpent();
    return Math.min(this.timeoutMs, capMs, remaining);
  }

  // ---------------------------------------------------------------------------
  // Dataflow list
  // ---------------------------------------------------------------------------

  /** Fetch all dataflows, with 1-hour caching. */
  async fetchDataflows(ctx: Context): Promise<Dataflow[]> {
    const cacheKey = 'imf/dataflows/v2/all';
    const cached = await ctx.state.get<Dataflow[]>(cacheKey);
    if (cached) {
      ctx.log.debug('Dataflows served from cache', { count: cached.length });
      return cached;
    }

    /**
     * Error boundary around the whole retry pipeline. Every entry point on this
     * server reaches the dataflow list (directly or via findDataflow), so an
     * unguarded failure here leaks the resolved upstream URL — and, on the
     * resource path, the upstream response body — into the client error.
     * Mirrors the boundary fetchDataflowStructure() already applies to the DSD path.
     */
    let raw: SdmxStructureResponse;
    try {
      raw = await this.readWithRetry(
        ctx,
        'ImfSdmxService.fetchDataflows',
        ctx.signal,
        async (signal, timeoutMs) => {
          const url = `${this.baseUrl}/structure/dataflow`;
          ctx.log.debug('Fetching dataflow list');
          const response = await fetchWithTimeout(url, timeoutMs, ctx, {
            headers: { Accept: 'application/json' },
            signal,
          });
          const body = this.parseJson<SdmxStructureResponse | null>(
            await response.text(),
            'dataflow list',
          );
          const dataflows = body?.data?.dataflows;
          if (!body || !Array.isArray(dataflows) || dataflows.length === 0) {
            throw serviceUnavailable('IMF API response carried no dataflows (dataflow list)');
          }
          return body;
        },
      );
    } catch (err: unknown) {
      // A caller's cancellation is not an unavailable catalog.
      if (ctx.signal.aborted) throw err;
      // Upstream detail stays server-side; only the controlled message goes out.
      ctx.log.error(
        'Dataflow list fetch failed',
        err instanceof Error ? err : new Error(String(err)),
      );
      throw serviceUnavailable(DATAFLOW_LIST_UNAVAILABLE_MESSAGE, {
        reason: 'dataflow_list_unavailable',
        retryable: true,
        recovery: { hint: DATAFLOW_LIST_RECOVERY_HINT },
      });
    }

    const dataflows = this.normalizeDataflows(raw);
    await ctx.state.set(cacheKey, dataflows, { ttl: DATAFLOWS_CACHE_TTL });
    ctx.log.info('Dataflows fetched and cached', { count: dataflows.length });
    return dataflows;
  }

  /**
   * Find a dataflow by id, optionally constraining by agencyId/version. The id is
   * trimmed and matched case-insensitively (the portal itself is case-sensitive),
   * with an exact spelling preferred; agencyId and version are trimmed and
   * matched case-insensitively too. Callers use the returned entry's spellings
   * downstream.
   */
  async findDataflow(
    dataflowId: string,
    agencyId: string | undefined,
    version: string | undefined,
    ctx: Context,
  ): Promise<Dataflow | undefined> {
    const all = await this.fetchDataflows(ctx);
    const wanted = dataflowId.trim();
    const inScope = all.filter(
      (df) => matchesLoosely(df.agencyId, agencyId) && matchesLoosely(df.version, version),
    );
    return (
      inScope.find((df) => df.id === wanted) ?? inScope.find((df) => matchesLoosely(df.id, wanted))
    );
  }

  /**
   * The not-found message for a findDataflow() miss. When the id exists under
   * another agency or version, the message names where, so the caller corrects
   * the constraint instead of the id — and `hint` replaces the tools' static
   * recovery, whose "omit agency_id and version" the message already says.
   */
  async describeDataflowMiss(
    dataflowId: string,
    agencyId: string | undefined,
    version: string | undefined,
    ctx: Context,
  ): Promise<DataflowMiss> {
    const notFound = `Dataflow '${dataflowId}' not found`;
    const variants = (await this.fetchDataflows(ctx)).filter((df) =>
      matchesLoosely(df.id, dataflowId),
    );
    const [first] = variants;
    if (!first) return { message: notFound };

    const constraint = [
      ...(agencyId !== undefined ? [`agency_id '${agencyId.trim()}'`] : []),
      ...(version !== undefined ? [`version '${version.trim()}'`] : []),
    ].join(' and ');
    const where = variants.map((df) => `${df.agencyId} ${df.version}`).join(', ');
    const fix =
      variants.length === 1
        ? 'omit agency_id and version to use it'
        : `pass one of these, or omit agency_id and version for ${first.agencyId} ${first.version}`;
    return {
      message: `${notFound} under ${constraint}. It exists under ${where} — ${fix}.`,
      hint: DATAFLOW_ELSEWHERE_HINT,
    };
  }

  // ---------------------------------------------------------------------------
  // Data structure (DSD + codelists)
  // ---------------------------------------------------------------------------

  /** Fetch indicator metadata lazily under the same deadline as catalog and availability reads. */
  fetchIndicatorIndex(catalog: Dataflow[], flows: Dataflow[], ctx: Context) {
    return indicatorIndex(catalog, flows, ctx, (path) =>
      this.readWithRetry(
        ctx,
        'ImfSdmxService.fetchIndicatorIndex',
        ctx.signal,
        async (signal, timeoutMs) => {
          const response = await fetchWithTimeout(
            `${this.baseUrl}/structure/${path}`,
            timeoutMs,
            ctx,
            {
              headers: { Accept: 'application/json' },
              signal,
            },
          );
          return this.parseJson<unknown>(await response.text(), 'indicator metadata');
        },
      ),
    );
  }

  /** Fetch and cache the hierarchy stubs associated with one resolved codelist version. */
  async fetchHierarchyParents(ref: ArtefactRef, ctx: Context, budgetMs?: number) {
    const key = `imf/hierarchy-parents/${ref.agencyId}/${ref.id}/${ref.version}`;
    const cached = await ctx.state.get<ReturnType<typeof normalizeHierarchyParents>>(key);
    if (cached) return cached;
    const raw = await this.readHierarchyStructure(
      'codelist',
      ref,
      'references=parents&detail=referencestubs',
      ctx,
      budgetMs,
    );
    const parents = normalizeHierarchyParents(raw, ref);
    await ctx.state.set(key, parents, { ttl: DSD_CACHE_TTL });
    return parents;
  }

  /** Fetch one exact hierarchy with the codelists it references for node labels. */
  async fetchHierarchy(ref: ArtefactRef, ctx: Context) {
    const key = `imf/hierarchy/v2/${ref.agencyId}/${ref.id}/${ref.version}`;
    const cached = await ctx.state.get<ReturnType<typeof normalizeHierarchy>>(key);
    if (cached) return cached;
    const raw = await this.readHierarchyStructure('hierarchy', ref, 'references=children', ctx);
    const hierarchy = normalizeHierarchy(raw, ref);
    await ctx.state.set(key, hierarchy, { ttl: DSD_CACHE_TTL });
    return hierarchy;
  }

  private async readHierarchyStructure(
    kind: 'codelist' | 'hierarchy',
    ref: ArtefactRef,
    query: string,
    ctx: Context,
    budgetMs?: number,
  ) {
    const identity = [ref.agencyId, ref.id, ref.version].map(encodeURIComponent).join('/');
    const text = await this.readWithRetry(
      ctx,
      'ImfSdmxService.readHierarchyStructure',
      ctx.signal,
      async (signal, timeoutMs) => {
        const response = await fetchWithTimeout(
          `${this.baseUrl}/structure/${kind}/${identity}?${query}`,
          timeoutMs,
          ctx,
          {
            headers: { Accept: 'application/json' },
            signal,
          },
        );
        return response.text();
      },
      budgetMs,
    );
    return this.parseJson<unknown>(text, kind);
  }

  /** Fetch DSD with all codelists for a dataflow, with 24-hour caching. */
  async fetchDataStructure(
    agencyId: string,
    dsdId: string,
    version: string,
    ctx: Context,
  ): Promise<DataflowStructure | undefined> {
    const cacheKey = `imf/dsd/v5/${agencyId}/${dsdId}/${version}`;
    const cached = await ctx.state.get<DataflowStructure>(cacheKey);
    if (cached) {
      ctx.log.debug('DSD served from cache', { dsdId });
      return cached;
    }

    const raw = await this.readWithRetry(
      ctx,
      'ImfSdmxService.fetchDataStructure',
      ctx.signal,
      async (signal, timeoutMs) => {
        const url = `${this.baseUrl}/structure/datastructure/${encodeURIComponent(agencyId)}/${encodeURIComponent(dsdId)}/${encodeURIComponent(version)}?references=all`;
        ctx.log.debug('Fetching data structure', { agencyId, dsdId, version });
        const response = await fetchWithTimeout(url, timeoutMs, ctx, {
          headers: { Accept: 'application/json' },
          signal,
        });
        // HTTP 204 (or an empty body) means the DSD id does not exist — a
        // definitive miss, not a transient error. Opt out of retry (retryable:
        // false) so callers fall through to the fallback immediately rather than
        // exhausting the retry budget against a guaranteed-empty response.
        const text = await response.text();
        if (response.status === 204 || text.trim() === '') {
          throw notFound(`Data structure '${dsdId}' not found`, {
            reason: 'dsd_not_found',
            retryable: false,
          });
        }
        return this.parseJson<SdmxStructureResponse>(text, 'data structure');
      },
    );

    const structure = this.normalizeDsd(raw, agencyId, dsdId, version);
    if (!structure) return;

    await ctx.state.set(cacheKey, structure, { ttl: DSD_CACHE_TTL });
    return structure;
  }

  /**
   * Fetch a dataflow's structure, resolving the DSD reference from the dataflow
   * list if not provided.
   */
  async fetchDataflowStructure(
    dataflowId: string,
    agencyId: string | undefined,
    version: string | undefined,
    ctx: Context,
  ): Promise<DataflowStructure> {
    const dataflow = await this.findDataflow(dataflowId, agencyId, version, ctx);
    if (!dataflow) {
      throw notFound(`Dataflow '${dataflowId}' not found`, {
        reason: 'dataflow_not_found',
        dataflowId,
      });
    }

    // Resolve the DSD from the dataflow's own `structure` URN. IMF names DSDs
    // independently of the flow (ER → DSD_ER_PUB, IIP → shared DSD_BOP), so the
    // legacy `DSD_<flow>` guess returns HTTP 204 for those and burns the retry
    // budget before falling through. The fallback (dataflow endpoint with
    // references=all) covers flows whose URN is absent or unparseable.
    const dsdRef = structureReference(dataflow.structure, 'DataStructure');

    // The catalog spelling, not the argument — findDataflow matched it case-insensitively.
    const { id } = dataflow;
    const fallback = () =>
      this.fetchDataflowStructureFallback(id, dataflow.agencyId, dataflow.version, ctx);

    // A caller's cancellation is not an unavailable structure: it skips the
    // fallback and leaves both catches untouched.
    let structure: DataflowStructure | undefined;
    try {
      structure = dsdRef
        ? await this.fetchDataStructure(
            dsdRef.agencyId,
            dsdRef.id,
            dsdRef.version.replaceAll('+', ''),
            ctx,
          ).catch((err: unknown) => {
            if (ctx.signal.aborted) throw err;
            return fallback();
          })
        : await fallback();
    } catch (err: unknown) {
      if (ctx.signal.aborted) throw err;
      // Both primary and fallback DSD fetch failed; throw a controlled message
      // (the raw McpError would carry the upstream URL path in its message).
      throw serviceUnavailable(`Structure unavailable for dataflow '${id}'`, {
        reason: 'structure_unavailable',
        dataflowId: id,
        retryable: true,
      });
    }

    if (!structure) {
      throw serviceUnavailable(`Structure unavailable for dataflow '${id}'`, {
        reason: 'structure_unavailable',
        dataflowId: id,
        retryable: true,
      });
    }

    // Pin identity to the dataflow's OWN values — a shared DSD (IIP → DSD_BOP)
    // must not overwrite the flow's public name/version/agency/description.
    // Dimensions and key_format legitimately flow from the (possibly shared)
    // DSD. The DSD's own version/id are surfaced additively as dsdVersion/dsdId.
    // Description falls back to the structure's only when the flow carries none,
    // so imf_get_database reports what imf_list_databases reports for the same id.
    const mergedDescription = dataflow.description ?? structure.description;
    return {
      ...structure,
      dataflowId: id,
      agencyId: dataflow.agencyId,
      version: dataflow.version,
      name: dataflow.name,
      dsdVersion: structure.version,
      ...(mergedDescription ? { description: mergedDescription } : {}),
    };
  }

  /** Fallback: fetch structure using the dataflow endpoint path directly. */
  private async fetchDataflowStructureFallback(
    dataflowId: string,
    agencyId: string,
    version: string,
    ctx: Context,
  ): Promise<DataflowStructure | undefined> {
    const cacheKey = `imf/dsd-fb/v5/${agencyId}/${dataflowId}/${version}`;
    const cached = await ctx.state.get<DataflowStructure>(cacheKey);
    if (cached) return cached;

    const raw = await this.readWithRetry(
      ctx,
      'ImfSdmxService.fetchDataflowStructureFallback',
      ctx.signal,
      async (signal, timeoutMs) => {
        const url = `${this.baseUrl}/structure/dataflow/${encodeURIComponent(agencyId)}/${encodeURIComponent(dataflowId)}/${encodeURIComponent(version)}?references=all`;
        ctx.log.debug('Fetching dataflow structure (fallback)', { agencyId, dataflowId, version });
        const response = await fetchWithTimeout(url, timeoutMs, ctx, {
          headers: { Accept: 'application/json' },
          signal,
        });
        const text = await response.text();
        return this.parseJson<SdmxStructureResponse>(text, 'dataflow structure (fallback)');
      },
    );

    const structure = this.normalizeDsd(raw, agencyId, dataflowId, version);
    if (structure) {
      await ctx.state.set(cacheKey, structure, { ttl: DSD_CACHE_TTL });
    }
    return structure;
  }

  // ---------------------------------------------------------------------------
  // Data query
  // ---------------------------------------------------------------------------

  /**
   * Fetch observations for a dataflow key over a time range. No cache — always live.
   * `lastNObservations` asks the portal for each series' last N cells, null
   * padding included; it rides the data request only, never the group probe. An
   * N the portal refuses is left off, which returns every series whole: no
   * series is that long.
   *
   * With the dataflow's `structure`, the request also names the attributes that
   * carry its release dates and, with `includeMethodologyNotes`, its note (see
   * releaseAttributeList). The portal answers HTTP 400 to a list holding an id its
   * current structure lacks, which a structure cached for a day can, so a refused
   * list is followed by the request without one: the release metadata is then null
   * and marked refused, and the observations are the ones the query always had.
   * `observationsOnly` skips the attribute recovery request, for a caller that reads no attributes.
   */
  async fetchData(
    agencyId: string,
    dataflowId: string,
    version: string,
    key: string,
    startPeriod: string | undefined,
    endPeriod: string | undefined,
    ctx: Context,
    signal?: AbortSignal,
    lastNObservations?: number,
    includeMethodologyNotes = false,
    structure?: StructureAttributes,
    observationsOnly = false,
  ): Promise<DataQueryResult> {
    const effectiveSignal = signal ?? ctx.signal;
    const request = (attributes: string | undefined) => {
      const queryParams = new URLSearchParams();
      if (attributes) queryParams.set('attributes', attributes);
      const window = portalTimeFilter(startPeriod, endPeriod);
      if (window) queryParams.set('c[TIME_PERIOD]', window);
      if (lastNObservations !== undefined && lastNObservations <= MAX_PORTAL_LAST_N) {
        queryParams.set('lastNObservations', String(lastNObservations));
      }
      const qsStr = queryParams.toString();
      const qs = qsStr ? `?${qsStr}` : '';

      return this.readWithRetry(
        ctx,
        'ImfSdmxService.fetchData',
        effectiveSignal,
        async (attemptSignal, timeoutMs) => {
          const url = `${this.baseUrl}/data/dataflow/${encodeURIComponent(agencyId)}/${encodeURIComponent(dataflowId)}/${encodeURIComponent(version)}/${encodeURIComponent(key)}${qs}`;
          ctx.log.debug('Fetching data', { agencyId, dataflowId, version, key, query: qsStr });
          const response = await fetchWithTimeout(url, timeoutMs, ctx, {
            headers: { Accept: 'application/json' },
            signal: attemptSignal,
          });
          return this.parseDataResponse(await response.text(), 'data query');
        },
      ).catch((err: unknown) => {
        throw dataRequestFailure(err, effectiveSignal);
      });
    };

    const weo = isWeoDataflow(agencyId, dataflowId);
    const releaseList =
      weo || !structure ? undefined : releaseAttributeList(structure, includeMethodologyNotes);
    let releaseMetadataRefused = false;
    const raw = await request(weo ? 'all' : releaseList).catch((err: McpError) => {
      // A 400 for the URL's length is key_too_long, which the shorter query would not change.
      if (!releaseList || err.data?.status !== 400 || err.data.reason === 'key_too_long') throw err;
      ctx.log.warning('Release attributes refused; requesting the data without them', {
        dataflowId,
      });
      releaseMetadataRefused = true;
      return request(undefined);
    });

    const requested: TextConcept[] = [];
    if (weo) {
      requested.push('latest_actual_annual_data', 'base_year');
      if (includeMethodologyNotes) requested.push('methodology_notes');
      requested.push(...sparseWeoFields(includeMethodologyNotes));
    } else if (
      includeMethodologyNotes &&
      structure?.countryMethodologyNotes &&
      !releaseMetadataRefused
    ) {
      requested.push('country_methodology_notes');
    }
    const probe: GroupProbeOutcome = observationsOnly
      ? {}
      : await this.fetchGroupAttributeOverlay(
          raw,
          agencyId,
          dataflowId,
          version,
          key,
          ctx,
          effectiveSignal,
          requested,
        );

    return {
      ...this.decodeObservations(
        raw,
        agencyId,
        dataflowId,
        key,
        startPeriod,
        endPeriod,
        probe.overlay,
        weo,
        includeMethodologyNotes,
        requested,
      ),
      ...(probe.unresolved ? { unresolvedAttributes: probe.unresolved } : {}),
      ...(releaseMetadataRefused ? { releaseMetadataRefused: true as const } : {}),
    };
  }

  /**
   * Recover dimension-group attributes the portal declared and shipped empty,
   * by asking for the same series under a key with one position widened to `*`.
   *
   * The response cannot be repaired after the fact — the values are simply not
   * in it — so the only recovery is a differently-shaped request. This one is
   * shaped to carry the attributes and nothing else: a single GET, no retry,
   * its own short timeout cut to what is left of the call's budget,
   * `ATTRIBUTES_ONLY_QUERY` so no observation comes
   * back, and the cheapest position to widen (see `widenedProbeKey`). Measured
   * live, it adds ~6.5 KB and ~0.25 s on `WEO` and ~4 KB on `PPI`, to queries
   * that would otherwise report no unit at all.
   *
   * It is an addition to the success path, so it may never turn one into a
   * failure: every exit keeps the query's observations, and the concepts it
   * does not recover stay `null`. What separates the exits is whether a probe
   * response was read. One that answered with nothing confirms the dataflow
   * publishes no value, and reports nothing. Any other exit once the probe
   * fires — a structure that will not resolve, no position to widen, a non-200,
   * a timeout, a spent call budget, an unparseable body — leaves the null unexplained, so it is
   * reported as `unresolved`, with the widened key when one was built. A
   * cancellation by the caller is not a probe outcome and is rethrown.
   *
   * It fires only for the shape it can fix. A key that already carries a `*` is
   * already the shape the probe would build, so its response is as complete as
   * the portal will make it; a payload with no series has nothing to annotate;
   * a payload whose groups carry values needs no help; and a key with no `+` on
   * a dimension the empty group is declared against was never suppressed, so
   * there is nothing in a second response for it to gain
   * (`plusOnGroupDimension`). Together those keep every ordinary query — any
   * key the portal answered completely, on any dataflow — at exactly one
   * upstream request.
   */
  private async fetchGroupAttributeOverlay(
    raw: SdmxDataResponse,
    agencyId: string,
    dataflowId: string,
    version: string,
    key: string,
    ctx: Context,
    signal: AbortSignal | undefined,
    requested: TextConcept[],
  ): Promise<GroupProbeOutcome> {
    if (key.includes('*')) return {};

    const dataset = raw.data?.dataSets?.[0];
    const dataStructure = raw.data?.structures?.[dataset?.structure ?? 0];
    const codedConcepts = suppressedGroupConcepts(dataStructure);
    const concepts = plusOnGroupDimension(key, dataStructure, codedConcepts) ? codedConcepts : [];
    if (requested.length && key.includes('+')) {
      concepts.push(...suppressedTextConcepts(dataset, dataStructure, key, requested));
    }
    if (concepts.length === 0) return {};
    // Last, because it is the only guard that walks the payload: a wide + key
    // resolves to thousands of series, and the cheap tests above have already
    // rejected every response shape but the one this can repair.
    if (Object.keys(dataset?.series ?? {}).length === 0) return {};

    let widened: ReturnType<typeof widenedProbeKey>;
    try {
      const structure = await this.fetchDataflowStructure(dataflowId, agencyId, version, ctx);
      widened = widenedProbeKey(key, structure.dimensions, dataStructure, concepts);
      if (!widened) {
        ctx.log.debug('Dimension-group probe not sent: no position to widen', { dataflowId });
        return { unresolved: { concepts } };
      }
      const probeKey = widened.key;

      const url = `${this.baseUrl}/data/dataflow/${encodeURIComponent(agencyId)}/${encodeURIComponent(dataflowId)}/${encodeURIComponent(version)}/${encodeURIComponent(probeKey)}?${ATTRIBUTES_ONLY_QUERY}`;
      ctx.log.debug('Probing for suppressed dimension-group attributes', {
        dataflowId,
        probeKey,
        concepts,
      });
      const response = await fetchWithTimeout(
        url,
        this.singleRequestTimeoutMs(ctx, GROUP_PROBE_TIMEOUT_MS),
        ctx,
        {
          headers: { Accept: 'application/json' },
          ...(signal ? { signal } : {}),
        },
      );
      const probe = this.parseDataResponse(await response.text(), 'dimension-group probe');
      const overlay = this.buildGroupOverlay(probe, concepts);
      return overlay ? { overlay } : {};
    } catch (err: unknown) {
      if (signal?.aborted) throw requestCancelled('IMF data request was cancelled.');
      // ctx.log reaches the client, so the failure is named by kind and status,
      // never by the fetch error's message, which carries the upstream origin.
      ctx.log.debug('Dimension-group probe failed; attributes left unresolved', {
        dataflowId,
        ...(err instanceof McpError
          ? { errorCode: err.code, errorSource: err.data?.errorSource, status: err.data?.status }
          : { errorName: err instanceof Error ? err.name : typeof err }),
      });
      return {
        unresolved: {
          concepts,
          ...(widened ? { widenedKey: widened.key, widenedDimension: widened.dimension } : {}),
        },
      };
    }
  }

  /**
   * Index a probe response's group rows by the codes they describe, per concept.
   *
   * The rows are read exactly as the main decode reads its own: a row belongs to
   * a concept only when the slots it constrains are the slots that concept's
   * relationship names, so a structure filing several attributes over different
   * dimension subsets cannot hand one of them another subset's row. What
   * differs is the address — each row's constrained slots are resolved to their
   * dimension codes here, because the two responses index their `values` lists
   * independently.
   *
   * A relationship naming the observation dimension, or one the probe's own
   * series dimensions do not carry, is dropped: a series key says nothing about
   * those, so no series could be shown to be in the group.
   */
  private buildGroupOverlay(
    raw: SdmxDataResponse,
    concepts: GroupedSeriesAttribute[],
  ): DimensionGroupOverlay | undefined {
    const dataset = raw.data?.dataSets?.[0];
    const structure = raw.data?.structures?.[dataset?.structure ?? 0];
    const defs = structure?.attributes?.dimensionGroup ?? [];
    const rows = Object.entries(dataset?.dimensionGroupAttributes ?? {});
    if (defs.length === 0 || rows.length === 0) return;

    const seriesDims = structure?.dimensions?.series ?? [];
    const slotOrder = [...seriesDims, ...(structure?.dimensions?.observation ?? [])].map(
      (dim) => dim.id,
    );

    const overlay: DimensionGroupOverlay = {};
    for (const concept of concepts) {
      const text =
        concept === 'unit' || concept === 'scale' || concept === 'decimals' ? undefined : concept;
      const attrIdx = text
        ? (textPosition(defs, text, slotOrder)?.index ?? -1)
        : findAttrIndex(defs, SERIES_ATTRIBUTE_ALIASES[concept]);
      const slots = dimensionGroupSlots(defs[attrIdx], slotOrder);
      if (!slots || slots.some((slot) => slot < 0 || slot >= seriesDims.length)) continue;

      const byCodes = new Map<string, string>();
      for (const [groupKey, row] of rows) {
        const parts = groupKey.split(':');
        const constrained = parts.flatMap((part, index) => (part === '' ? [] : [index]));
        if (constrained.length !== slots.length) continue;
        if (constrained.some((slot, index) => slot !== slots[index])) continue;

        const value = text
          ? groupText(text, row[attrIdx])
          : this.resolveAttrValue(attrIdx, row, defs);
        if (value == null) continue;

        const codes = slots.map((slot) => {
          const dimension = seriesDims[slot];
          const valueIdx = Number.parseInt(parts[slot] ?? '', 10);
          const code = dimension?.values[valueIdx];
          return code?.id ?? code?.value ?? parts[slot] ?? '';
        });
        byCodes.set(codes.join(':'), value);
      }

      if (byCodes.size > 0) {
        overlay[concept] = {
          dimensions: slots.map((slot) => seriesDims[slot]?.id ?? ''),
          byCodes,
        };
      }
    }

    return Object.keys(overlay).length > 0 ? overlay : undefined;
  }

  // ---------------------------------------------------------------------------
  // Availability constraint (SDMX 2.1 — used for no_data enrichment)
  // ---------------------------------------------------------------------------

  /**
   * SDMX 2.1 availableconstraint URL for one dataflow, with the 2.1 base derived
   * from the configured 3.0 one (`…/sdmx/3.0` → `…/sdmx/2.1`). The flow is named
   * by its full `agency,id,version` reference, the identity the data request
   * already uses: the portal resolves a bare id as `all:<id>(latest)`, and for a
   * flow such as IMF.SPR's GPT that answers 404 rather than a constraint. `key` is
   * the path segment after the flow — empty for the dataflow-wide form.
   */
  private availabilityUrl(dataflow: DataflowRef, key: string): string {
    const base21 = this.baseUrl.replace(/\/sdmx\/3\.0\/?$/, '/sdmx/2.1');
    const flowRef = [dataflow.agencyId, dataflow.id, dataflow.version]
      .map((part) => encodeURIComponent(part))
      .join(',');
    return `${base21}/availableconstraint/${flowRef}/${key}`;
  }

  /**
   * Query the SDMX 2.1 availableconstraint endpoint for a dataflow + first-dimension code.
   * Returns parsed availability info (series_count, per-dimension codes, time range).
   *
   * Pass an empty `firstDimensionCode` for the dataflow-wide constraint. That form
   * is the only one that separates a dataflow publishing nothing from a single
   * uncovered code: a key-scoped constraint reports `series_count: 0` and an empty
   * cube region for both, while the unscoped one reports the dataflow's own total
   * and the codes that do have data.
   *
   * Returns null on any failure so callers can degrade gracefully — except a
   * caller's cancellation, which is rethrown untouched rather than read as a miss.
   */
  async fetchAvailabilityConstraint(
    dataflow: DataflowRef,
    firstDimensionCode: string,
    ctx: Context,
    signal?: AbortSignal,
  ): Promise<AvailabilityResult | null> {
    const url = this.availabilityUrl(
      dataflow,
      firstDimensionCode ? `${encodeURIComponent(firstDimensionCode)}..` : '',
    );

    const effectiveSignal = signal ?? ctx.signal;

    try {
      const response = await fetchWithTimeout(
        url,
        this.singleRequestTimeoutMs(ctx, AVAILABILITY_TIMEOUT_MS),
        ctx,
        {
          headers: { Accept: 'application/xml, text/xml' },
          signal: effectiveSignal,
        },
      );

      // fetchWithTimeout throws on any non-2xx, so a returned response is always ok.
      const xml = await response.text();
      return this.parseAvailabilityXml(xml);
    } catch (err: unknown) {
      if (ctx.signal.aborted) throw err;
      return null;
    }
  }

  /**
   * Fetch uncapped coverage for a canonical key or the whole flow, cached for an hour.
   * Unlike fetchAvailabilityConstraint(), this is a positive discovery
   * surface: it preserves every code and fails explicitly when coverage cannot
   * be established rather than degrading to a codelist response.
   */
  async fetchDataflowAvailability(
    dataflow: DataflowRef,
    ctx: Context,
    signal?: AbortSignal,
    key?: string,
  ): Promise<DataflowAvailabilityResult> {
    const { agencyId, id: dataflowId, version } = dataflow;
    const scope = key?.split('.').some((member) => member !== '*') ? encodeURIComponent(key) : '';
    // v2: time_period_end became the inclusive last day; a v1 entry on a persistent store holds the exclusive end.
    const cacheKey = `imf/availability/v2/dataflow/${agencyId}/${dataflowId}/${version}`;
    const url = this.availabilityUrl(dataflow, scope);
    const cached = scope
      ? this.scopedCoverage.get(url)
      : await ctx.state.get<DataflowAvailabilityResult>(cacheKey);
    if (cached) {
      ctx.log.debug('Dataflow availability served from cache', { agencyId, dataflowId, version });
      return cached;
    }

    const effectiveSignal = signal ?? ctx.signal;

    try {
      const response = await fetchWithTimeout(
        url,
        this.singleRequestTimeoutMs(ctx, AVAILABILITY_TIMEOUT_MS),
        ctx,
        {
          headers: { Accept: 'application/xml, text/xml' },
          signal: effectiveSignal,
        },
      );

      const availability = this.parseDataflowAvailabilityXml(await response.text());
      if (!availability) throw new Error('Availability response was not a usable SDMX constraint');

      if (scope) this.scopedCoverage.set(url, availability);
      else await ctx.state.set(cacheKey, availability, { ttl: DATAFLOW_AVAILABILITY_CACHE_TTL });
      return availability;
    } catch (err: unknown) {
      // A caller's cancellation is not unavailable coverage.
      if (ctx.signal.aborted || effectiveSignal.aborted) throw err;
      if (scope && err instanceof McpError && err.data?.errorSource === 'FetchHttpError') {
        const refusal = refusedKeyUrl(Number(err.data.status), err.data.body);
        if (refusal) throw refusal;
      }
      ctx.log.error(
        'Dataflow availability fetch failed',
        err instanceof Error ? err : new Error(String(err)),
        { agencyId, dataflowId, version },
      );
      throw serviceUnavailable(
        `Availability coverage is unavailable for dataflow '${dataflowId}'`,
        {
          reason: 'availability_unavailable',
          retryable: true,
          recovery: {
            hint: 'Retry in a few moments; the IMF availability endpoint did not return usable coverage.',
          },
        },
      );
    }
  }

  /**
   * Parse the SDMX 2.1 availableconstraint XML response.
   * Extracts series_count annotation, cube-region com:KeyValue entries, and time annotations.
   * Null when the body carries no series count, and so states no coverage.
   */
  private parseAvailabilityXml(xml: string): AvailabilityResult | null {
    const series_count = constraintSeriesCount(xml);
    if (series_count === undefined) return null;

    // Cube region KeyValues: <com:KeyValue id="DIMENSION"> <com:Value>CODE</com:Value> ... </com:KeyValue>
    const available_codes: Record<string, AvailabilityDimension> = {};
    for (const kvMatch of xml.matchAll(
      /<com:KeyValue\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/com:KeyValue>/gi,
    )) {
      const dimId = kvMatch[1] ?? '';
      const inner = kvMatch[2] ?? '';
      if (!dimId) continue;

      const values = [...inner.matchAll(/<com:Value>([^<]+)<\/com:Value>/gi)]
        .map((m) => m[1]?.trim() ?? '')
        .filter(Boolean);

      if (values.length > 0) {
        // count is pre-cap; codes may be a prefix of it — see AvailabilityDimension.
        available_codes[dimId] = {
          count: values.length,
          codes: values.slice(0, AVAILABILITY_CODE_CAP),
        };
      }
    }

    return { series_count, available_codes, ...constraintCoverage(xml) };
  }

  /** Parse an uncapped availability constraint for discovery. */
  private parseDataflowAvailabilityXml(xml: string): DataflowAvailabilityResult | null {
    const series_count = constraintSeriesCount(xml);
    if (series_count === undefined) return null;

    const availableCodes = new Map<string, Set<string>>();
    for (const kvMatch of xml.matchAll(
      /<com:KeyValue\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/com:KeyValue>/gi,
    )) {
      const dimensionId = kvMatch[1] ?? '';
      if (!dimensionId) continue;
      const values = availableCodes.get(dimensionId) ?? new Set<string>();
      for (const match of (kvMatch[2] ?? '').matchAll(/<com:Value>([^<]+)<\/com:Value>/gi)) {
        const value = match[1]?.trim();
        if (value) values.add(value);
      }
      availableCodes.set(dimensionId, values);
    }

    if (series_count > 0 && ![...availableCodes.values()].some((values) => values.size > 0)) {
      return null;
    }

    const available_codes = Object.fromEntries(
      [...availableCodes].map(([dimensionId, values]) => [dimensionId, [...values]]),
    );

    return { series_count, available_codes, ...constraintCoverage(xml) };
  }

  // ---------------------------------------------------------------------------
  // Normalizers
  // ---------------------------------------------------------------------------

  private normalizeDataflows(raw: SdmxStructureResponse): Dataflow[] {
    const flows = raw.data?.dataflows ?? [];
    return flows.map((f) => ({
      id: f.id,
      agencyId: f.agencyID ?? 'IMF',
      version: f.version ?? '1.0',
      name: f.names?.en ?? f.id,
      ...(f.names?.en === undefined ? { nameIsFallback: true as const } : {}),
      ...(f.descriptions?.en ? { description: f.descriptions.en } : {}),
      ...(f.structure ? { structure: f.structure } : {}),
    }));
  }

  private normalizeDsd(
    raw: SdmxStructureResponse,
    agencyId: string,
    id: string,
    version: string,
  ): DataflowStructure | undefined {
    const dsds = raw.data?.dataStructures ?? [];
    const codelists = raw.data?.codelists ?? [];
    const dataflows = raw.data?.dataflows ?? [];

    const clMap = new Map<string, { entries: CodelistEntry[]; ref?: ArtefactRef }>();
    for (const cl of codelists) {
      const entries: CodelistEntry[] = (cl.codes ?? []).map((c) => ({
        id: c.id,
        name: c.names?.en ?? c.id,
        ...codeDefinition(c.descriptions?.en, c.names?.en ?? c.id),
        ...(c.names?.en === undefined ? { nameIsFallback: true as const } : {}),
      }));
      const codelist = {
        entries,
        ...(cl.agencyID && cl.version
          ? { ref: { id: cl.id, agencyId: cl.agencyID, version: cl.version } }
          : {}),
      };
      clMap.set(cl.id, codelist);
      if (cl.agencyID) {
        clMap.set(`${cl.agencyID}:${cl.id}`, codelist);
        clMap.set(`${cl.agencyID}:${cl.id}:${cl.version ?? '1.0'}`, codelist);
      }
    }

    /**
     * Build a concept map so each dimension can reach its concept, which carries
     * the human-readable label and — on IMF-authored DSDs — the authoritative
     * codelist reference. A dimension's `conceptIdentity` URN cites the scheme
     * with a wildcard version (`CS_NEA(2.0+.0)`) while the shipped scheme is
     * concrete (`2.0.0`), so version is not a usable key component.
     */
    const conceptMap = new Map<string, SdmxConcept>();
    for (const cs of raw.data?.conceptSchemes ?? []) {
      for (const concept of cs.concepts ?? []) {
        if (cs.agencyID) conceptMap.set(`${cs.agencyID}:${cs.id}.${concept.id}`, concept);
        conceptMap.set(`${cs.id}.${concept.id}`, concept);
      }
    }

    /** Resolve a Codelist URN against the shipped codelists, widening the key on each miss. */
    const codelistFromUrn = (urn: string | undefined) => {
      if (!urn) return;
      const ref = structureReference(urn, 'Codelist');
      if (!ref) return;
      // The URN's version routinely trails the shipped codelist's patch
      // (CL_CTOT_INDICATOR cited at 2.0.0, shipped at 2.0.1), so an exact-version
      // miss is normal — fall back to the agency-qualified id, then the bare id.
      for (const key of [
        `${ref.agencyId}:${ref.id}:${ref.version.replaceAll('+', '')}`,
        `${ref.agencyId}:${ref.id}`,
        ref.id,
      ]) {
        const found = clMap.get(key);
        if (found?.entries.length) return found;
      }
      return;
    };

    const dsd = dsds[0];
    if (!dsd) return;

    // Every IMF structure has dimensions. One without them could not check a key.
    const dimList = dsd.dataStructureComponents?.dimensionList?.dimensions ?? [];
    if (dimList.length === 0) return;

    // IMF SDMX 3.0 uses `position` (SDMX 3.0 spec); legacy used `keyPosition`.
    const sorted = [...dimList].sort(
      (a, b) => (a.position ?? a.keyPosition ?? 0) - (b.position ?? b.keyPosition ?? 0),
    );

    /**
     * Flow token for the IMF naming-convention fallback. It comes from the DSD's
     * OWN id, not the queried dataflow id — IIP shares DSD_BOP, whose codelists
     * are CL_BOP_*, and ER → DSD_ER_PUB carries a publication suffix. The
     * convention is CL_<FLOW>_<DIM> / CL_<FLOW>_<DIM>_PUB (flow-specific) then
     * CL_<DIM> / CL_<DIM>_PUB (shared), with the flow token tried both with the
     * suffix (DSD_ER_PUB → ER_PUB) and stripped (→ ER).
     */
    const resolvedDsdId = dsd.id ?? id;

    const dimensions: Dimension[] = sorted.map((d, idx) => {
      const dimId = d.id ?? `DIM_${idx}`;

      // The dimension's concept carries its label and, on IMF-authored DSDs, the
      // only machine-readable codelist reference.
      const conceptRef =
        typeof d.conceptIdentity === 'string'
          ? structureReference(d.conceptIdentity, 'Concept')
          : undefined;
      const concept = conceptRef
        ? (conceptMap.get(`${conceptRef.agencyId}:${conceptRef.id}.${conceptRef.conceptId}`) ??
          conceptMap.get(`${conceptRef.id}.${conceptRef.conceptId}`))
        : undefined;

      /**
       * Codelist resolution, authoritative references first:
       * 1. The dimension's own `localRepresentation.enumeration` URN — present on
       *    the ESTAT- and IAEG-SDGs-authored structures (NA_MAIN, SDG).
       * 2. The concept's `coreRepresentation.enumeration` URN — the reference on
       *    IMF-authored structures, which omit `localRepresentation` entirely.
       *    This resolves the dimensions whose codelist the naming convention
       *    cannot name: QNEA's CL_NEA_* (flow token differs from the DSD id),
       *    DIP/IMTS's COUNTERPART_COUNTRY (reuses the primary CL_*_COUNTRY), and
       *    LS's CL_LS_TYPE_OF_TRANSFORMAtION (upstream casing typo, cited verbatim).
       * 3. The IMF naming convention — for dimensions neither URN resolves.
       */
      let codelist =
        codelistFromUrn(d.localRepresentation?.enumeration) ??
        codelistFromUrn(concept?.coreRepresentation?.enumeration);

      if (!codelist) {
        // Some shared codelists key off the concept rather than the dimension id
        // (FREQUENCY dim → CL_FREQ codelist), so both tokens are tried.
        for (const k of conventionKeys(resolvedDsdId, dimId, conceptRef?.conceptId)) {
          const found = clMap.get(k);
          if (found?.entries.length) {
            codelist = found;
            break;
          }
        }
      }

      return {
        id: dimId,
        name: concept?.names?.en ?? dimId,
        position: d.position ?? d.keyPosition ?? idx,
        codelist: codelist?.entries ?? [],
        ...(codelist?.ref ? { codelistRef: codelist.ref } : {}),
      };
    });

    // Build key format string from sorted dimension ids
    const keyFormat = dimensions.map((d) => d.id).join('.');

    /**
     * Fall back to the dataflow entry only when it is the one being normalized.
     * A `?references=all` DSD payload lists every flow sharing the structure, in
     * an order the portal does not hold stable (DSD_GFS lists its six flows, and
     * which comes first varies between requests), so `dataflows[0]` is an
     * arbitrary sibling — reading name or description off it hands the caller
     * another flow's identity. The match resolves on the fallback path, where
     * `id` is the dataflow id; on the DSD path `id` is the DSD's own id, which
     * no dataflow entry carries, so nothing matches and the DSD's own values
     * stand. Either way fetchDataflowStructure() pins the flow's identity on top.
     */
    const df = dataflows.find((f) => f.id === id);
    const { attributes, metadataAttributeUsages } =
      dsd.dataStructureComponents?.attributeList ?? {};
    const name = dsd.names?.en ?? df?.names?.en ?? id;
    const description = dsd.descriptions?.en ?? df?.descriptions?.en;

    return {
      dataflowId: id,
      agencyId: dsd.agencyID ?? agencyId,
      version: dsd.version ?? version,
      dsdId: resolvedDsdId,
      name,
      ...(description ? { description } : {}),
      keyFormat,
      dimensions,
      attributeIds: (attributes ?? []).map((attribute) => attribute.id),
      ...(metadataAttributeUsages?.some(
        ({ metadataAttributeReference, attributeRelationship: { dimensions } }) =>
          metadataAttributeReference === METHODOLOGY_NOTES &&
          dimensions?.length === 1 &&
          dimensions[0] === 'COUNTRY',
      )
        ? { countryMethodologyNotes: true as const }
        : {}),
      datasetAttributeIds: (metadataAttributeUsages ?? [])
        .filter(({ attributeRelationship }) => attributeRelationship.none)
        .map(({ metadataAttributeReference }) => metadataAttributeReference),
    };
  }

  private decodeObservations(
    raw: SdmxDataResponse,
    agencyId: string,
    dataflowId: string,
    key: string,
    startPeriod?: string,
    endPeriod?: string,
    overlay?: DimensionGroupOverlay,
    weo = false,
    includeMethodologyNotes = false,
    requested: TextConcept[] = [],
  ): DataQueryResult {
    const dataset = raw.data?.dataSets?.[0];
    const structure = raw.data?.structures?.[dataset?.structure ?? 0];

    // Observation dimension (TIME_PERIOD)
    const obsDims = structure?.dimensions?.observation ?? [];
    const timeDim = obsDims[0];
    const timeValues = timeDim?.values ?? [];

    // Series attributes (UNIT, SCALE, DECIMALS_DISPLAYED, etc.)
    const seriesAttrs = structure?.attributes?.series ?? [];
    const obsAttrs = structure?.attributes?.observation ?? [];
    const groupAttrs = structure?.attributes?.dimensionGroup ?? [];

    const measures = structure?.measures?.observation ?? [];
    const offset = measures.length || 1;
    const obsUnitIdx = findAttrIndex(obsAttrs, SERIES_ATTRIBUTE_ALIASES.unit);
    const obsScaleIdx = findAttrIndex(obsAttrs, SERIES_ATTRIBUTE_ALIASES.scale);
    const investment = agencyId === 'IMF.STA' && dataflowId === 'AI_HUB_AI_INVESTMENT';
    const statusObsIdx = findAttrIndex(obsAttrs, OBSERVATION_STATUS_ALIASES);
    const statusCodes = obsAttrs[statusObsIdx]?.values;
    const refPeriodObsIdx = obsAttrs.findIndex((a) => a.id === REFERENCE_PERIOD_OBSERVATION_ID);
    const refPeriodObsCodes = obsAttrs[refPeriodObsIdx]?.values;

    // Find attribute indices in series attributes, across every id the portal
    // spells each attribute with (see SERIES_ATTRIBUTE_ALIASES).
    const unitIdx = findAttrIndex(seriesAttrs, SERIES_ATTRIBUTE_ALIASES.unit);
    const scaleIdx = findAttrIndex(seriesAttrs, SERIES_ATTRIBUTE_ALIASES.scale);
    const decimalsIdx = findAttrIndex(seriesAttrs, SERIES_ATTRIBUTE_ALIASES.decimals);
    const refPeriodIdx = findAttrIndex(seriesAttrs, REFERENCE_PERIOD_SERIES_ALIASES);
    const refPeriodCodes = seriesAttrs[refPeriodIdx]?.values;

    // Series-level dimensions for decoding the colon-separated series key ("0:0:0").
    const seriesDims = structure?.dimensions?.series ?? [];

    /**
     * The same three concepts, located again in the dimensionGroup list, each
     * paired with the key slots its own relationship names. The two lists are
     * disjoint by construction — a DSD declares each attribute at one
     * relationship — so an id resolved here is one the series list does not carry.
     */
    const groupUnitIdx = findAttrIndex(groupAttrs, SERIES_ATTRIBUTE_ALIASES.unit);
    const groupScaleIdx = findAttrIndex(groupAttrs, SERIES_ATTRIBUTE_ALIASES.scale);
    const groupDecimalsIdx = findAttrIndex(groupAttrs, SERIES_ATTRIBUTE_ALIASES.decimals);
    const groupSlotOrder = [...seriesDims, ...obsDims].map((dim) => dim.id);
    const groupUnitSlots = dimensionGroupSlots(groupAttrs[groupUnitIdx], groupSlotOrder);
    const groupScaleSlots = dimensionGroupSlots(groupAttrs[groupScaleIdx], groupSlotOrder);
    const groupDecimalsSlots = dimensionGroupSlots(groupAttrs[groupDecimalsIdx], groupSlotOrder);
    const groupRowFor =
      requested.length || groupUnitSlots || groupScaleSlots || groupDecimalsSlots
        ? buildDimensionGroupLookup(dataset?.dimensionGroupAttributes)
        : undefined;
    /** The row of the group covering this series, or an empty row when there is none. */
    const groupRowOf = (slots: number[] | undefined, keyParts: string[]) =>
      (slots && groupRowFor?.(slots, keyParts)) ?? NO_ATTRIBUTE_ROW;
    const textPositions = new Map<TextConcept, { index: number; slots: number[] }>();
    const seriesIds = seriesDims.map(({ id }) => id);
    for (const concept of requested) {
      const position = textPosition(groupAttrs, concept, seriesIds);
      if (position) textPositions.set(concept, position);
    }
    const countryNotes: Record<string, string | null> = Object.create(null);
    const countryUpdateIndex = weo
      ? seriesAttrs.findIndex(({ id }) => id === 'COUNTRY_UPDATE_DATE')
      : -1;

    /**
     * The same group statement, recovered from a probe response when this one
     * declared the group and shipped it empty. Positioned against THIS payload's
     * series dimensions, since the overlay is addressed by dimension id and
     * code — the two responses order their `values` lists independently.
     */
    const overlayPositions = new Map<GroupedSeriesAttribute, number[]>();
    if (overlay) {
      const seriesDimIds = seriesDims.map((dim) => dim.id);
      for (const concept of SERIES_ATTRIBUTE_CONCEPTS) {
        const entry = overlay[concept];
        if (!entry) continue;
        const positions = entry.dimensions.map((id) => seriesDimIds.indexOf(id));
        if (positions.some((position) => position < 0)) continue;
        overlayPositions.set(concept, positions);
      }
    }
    const overlayValueOf = (concept: GroupedSeriesAttribute, codeParts: string[]) => {
      const positions = overlayPositions.get(concept);
      if (!positions) return null;
      return (
        overlay?.[concept]?.byCodes.get(
          positions.map((position) => codeParts[position] ?? '').join(':'),
        ) ?? null
      );
    };

    const series = dataset?.series ?? {};
    const observations: Observation[] = [];
    const seriesAttributesByKey: Record<string, SeriesAttributes> = {};
    /** The flat field describes the first series decoded only — see DataQueryResult. */
    let firstSeriesAttributes: SeriesAttributes | undefined;

    for (const [seriesKey, seriesData] of Object.entries(series)) {
      // Decode the series key ("0:1:0") into dimension code values ("USA.NGDP_RPCH.A").
      const seriesKeyParts = seriesKey.split(':');
      const seriesCodeParts = seriesDims.map((dim, dimIdx) => {
        const valIdx = parseInt(seriesKeyParts[dimIdx] ?? '0', 10);
        const val = dim.values[valIdx];
        return val?.id ?? val?.value ?? seriesKeyParts[dimIdx] ?? '';
      });
      const decodedSeriesKey = seriesCodeParts.join('.');

      /**
       * Attributes belong to the series that carries them. Assigning them to one
       * shared variable inside this loop let the last series decoded overwrite
       * every earlier one, so a `USA.NGDPD+NGDP_RPCH.A` query reported a single
       * scale for two series that do not share it.
       */
      const attrs = seriesData.attributes ?? NO_ATTRIBUTE_ROW;
      /**
       * The group a series falls in describes it as truly as its own attribute
       * row does — the two lists just partition the DSD's attributes by how many
       * of the key dimensions each one is declared against. Reading only the
       * series row is what reported `unit: null` across most of the catalog,
       * where `UNIT` is declared against the indicator alone.
       *
       * Each concept is read from the group its own relationship names, so a
       * structure filing several attributes over different dimension subsets
       * cannot hand one of them a row that describes a different set of series.
       *
       * The series row still wins any concept both lists somehow carry: a
       * relationship over the whole key describes one series, a group describes
       * a set of them, and the narrower statement is the one to keep. The
       * probe overlay is last of all: it is the same group statement this
       * payload should have carried, so it answers only where the payload
       * itself said nothing.
       */
      const decodedAttributes: SeriesAttributes = {
        unit:
          this.resolveAttrValue(unitIdx, attrs, seriesAttrs) ??
          this.resolveAttrValue(
            groupUnitIdx,
            groupRowOf(groupUnitSlots, seriesKeyParts),
            groupAttrs,
          ) ??
          overlayValueOf('unit', seriesCodeParts),
        scale:
          this.resolveAttrValue(scaleIdx, attrs, seriesAttrs) ??
          this.resolveAttrValue(
            groupScaleIdx,
            groupRowOf(groupScaleSlots, seriesKeyParts),
            groupAttrs,
          ) ??
          overlayValueOf('scale', seriesCodeParts),
        decimals:
          this.resolveDecimalsValue(decimalsIdx, attrs, seriesAttrs) ??
          this.resolveDecimalsValue(
            groupDecimalsIdx,
            groupRowOf(groupDecimalsSlots, seriesKeyParts),
            groupAttrs,
          ) ??
          toDecimals(overlayValueOf('decimals', seriesCodeParts)),
      };
      if (weo) {
        decodedAttributes.latest_actual_annual_data = null;
        decodedAttributes.base_year = null;
        decodedAttributes.country_update_date = readLiteralText(attrs[countryUpdateIndex]);
        if (includeMethodologyNotes) decodedAttributes.methodology_notes = null;
      }
      for (const [concept, { slots, index }] of textPositions) {
        const value =
          groupText(concept, groupRowOf(slots, seriesKeyParts)[index]) ??
          overlayValueOf(concept, seriesCodeParts);
        if (concept === 'country_methodology_notes') {
          const [countrySlot] = slots;
          const country = countrySlot === undefined ? undefined : seriesCodeParts[countrySlot];
          if (country !== undefined) countryNotes[country] = value;
        } else if (value !== null) {
          decodedAttributes[concept] = value;
        }
      }
      // Series row only, and present only when the row carries one.
      const referencePeriod = codeOrLiteral(
        refPeriodIdx >= 0 ? attrs[refPeriodIdx] : undefined,
        refPeriodCodes,
      );
      if (referencePeriod != null) decodedAttributes.reference_period = referencePeriod;
      seriesAttributesByKey[decodedSeriesKey] = decodedAttributes;
      // First write wins. Counting the map's keys here instead made the decode
      // quadratic in series count — a `*` key on a wide dataflow resolves to
      // tens of thousands of series, and the count was recomputed for each one.
      firstSeriesAttributes ??= decodedAttributes;

      const entries = Object.entries(seriesData.observations ?? {});
      /** Observation metadata describes the series only when populated cells agree. */
      const consensus = (index: number) => {
        if (index < 0) return null;
        const codes = obsAttrs[index]?.values;
        let agreed: string | null = null;
        for (const [, cells] of entries) {
          const cell = cells?.[offset + index];
          if (cell == null || cell === '') continue;
          const value = codeOrLiteral(cell, codes);
          if (agreed !== null && agreed !== value) return null;
          agreed = value;
        }
        return agreed;
      };
      decodedAttributes.unit ??= consensus(obsUnitIdx);
      decodedAttributes.scale ??= consensus(obsScaleIdx);
      // Only this flow publishes scaled amounts. SDG also declares UNIT_MULT=6 but sends base units.
      const millions = investment && decodedAttributes.scale === '6';
      for (const [obsIdx, obsValues] of entries) {
        const timeIdx = parseInt(obsIdx, 10);
        // IMF SDMX 3.0 uses `value` field for time periods; fallback to `id` for legacy compat.
        const timePeriod = timeValues[timeIdx]?.value ?? timeValues[timeIdx]?.id ?? obsIdx;

        /**
         * The status resolves the way series attributes do: through the
         * definition's `values` when it has them, and as the literal the cell
         * carries when it does not. Both forms are published: `STATUS` ships
         * uncoded (`[null, null, 0, "T"]`), `NA_MAIN` and `SDG` ship a coded
         * `OBS_STATUS`. The observation's reference period resolves the same way,
         * and is never filled in from the series row.
         */
        const status = codeOrLiteral(
          statusObsIdx >= 0 ? obsValues?.[statusObsIdx + offset] : undefined,
          statusCodes,
        );
        const referencePeriod = codeOrLiteral(
          refPeriodObsIdx >= 0 ? obsValues?.[refPeriodObsIdx + offset] : undefined,
          refPeriodObsCodes,
        );

        observations.push({
          series_key: decodedSeriesKey,
          time_period: timePeriod,
          ...observationMeasures(obsValues ?? NO_ATTRIBUTE_ROW, measures, millions),
          status,
          ...(referencePeriod != null ? { reference_period: referencePeriod } : {}),
        });
      }
    }

    return {
      dataflowId,
      key,
      ...decodeReleaseMetadata(
        structure?.attributes?.dataSet,
        dataset?.attributes,
        includeMethodologyNotes,
      ),
      ...(requested.includes('country_methodology_notes')
        ? { countryMethodologyNotes: countryNotes }
        : {}),
      ...(startPeriod ? { startPeriod } : {}),
      ...(endPeriod ? { endPeriod } : {}),
      // Oldest period first, across frequencies — the order every consumer's prefix assumes.
      observations: sortByPeriod(observations),
      seriesAttributes: firstSeriesAttributes ?? { unit: null, scale: null, decimals: null },
      seriesAttributesByKey,
    };
  }

  private resolveAttrValue(
    attrIdx: number,
    attrValues: unknown[],
    attrDefs: Array<{ id: string; values?: Array<{ id: string; name?: string }> }>,
  ): string | null {
    if (attrIdx < 0 || attrIdx >= attrValues.length) return null;
    const raw = attrValues[attrIdx];
    if (raw == null) return null;
    // Coded cells arrive as JSON numbers, free-text ones as strings.
    const value = String(raw);
    const def = attrDefs[attrIdx];
    if (def?.values) {
      const idx = parseInt(value, 10);
      if (!Number.isNaN(idx)) return def.values[idx]?.name ?? def.values[idx]?.id ?? value;
    }
    return value;
  }

  /**
   * The precision attribute is coded like the rest: the series entry holds an
   * index into the attribute definition's `values`, not the digit count. Read
   * straight, WEO's `[0, 0, 0, …]` against `values: [{ id: "3" }]` reports 0
   * decimals for a series that displays 3. Resolving through the definition first
   * — and falling back to the literal when the attribute ships no `values` — is
   * what makes the number mean what it says.
   *
   * Both paths are reached in the catalog and both are alias-independent, since
   * the index is resolved before this runs: `DECIMALS_DISPLAYED` and NA_MAIN's
   * `DECIMALS` ship `values` and resolve through them, while PCPS's
   * `DECIMAL_DISPLAYED` ships none and falls back to its literal.
   */
  private resolveDecimalsValue(
    attrIdx: number,
    attrValues: unknown[],
    attrDefs: Array<{ id: string; values?: Array<{ id: string; name?: string }> }>,
  ): number | null {
    return toDecimals(this.resolveAttrValue(attrIdx, attrValues, attrDefs));
  }

  /**
   * A data response a reader can decode: a first dataset, and the structure it
   * points to with the dimensions that name its rows. The portal sends all of
   * them on every answer, an empty one included, whose dataset only lacks its
   * `series`. A body without one is an upstream failure, so this throws the
   * transient error `withRetry` repeats.
   */
  private parseDataResponse(text: string, context: string): SdmxDataResponse {
    const body = this.parseJson<SdmxDataResponse | null>(text, context);
    const dataset = body?.data?.dataSets?.[0];
    const dimensions = dataset && body?.data?.structures?.[dataset.structure ?? 0]?.dimensions;
    if (!body || !dimensions?.series?.length || !dimensions.observation?.length) {
      throw serviceUnavailable(`IMF API response carried no SDMX data (${context})`);
    }
    return body;
  }

  private parseJson<T>(text: string, context: string): T {
    if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
      throw serviceUnavailable(`IMF API returned HTML instead of JSON (${context})`);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw serviceUnavailable(`Failed to parse IMF API response as JSON (${context})`);
    }
  }
}

// ---------------------------------------------------------------------------
// Init/accessor pattern
// ---------------------------------------------------------------------------

let _service: ImfSdmxService | undefined;

export function initImfSdmxService(
  config: AppConfig,
  storage: StorageService,
  baseUrl: string,
  timeoutMs: number,
): void {
  _service = new ImfSdmxService(config, storage, baseUrl, timeoutMs);
}

export function getImfSdmxService(): ImfSdmxService {
  if (!_service) {
    throw new Error('ImfSdmxService not initialized — call initImfSdmxService() in setup()');
  }
  return _service;
}
