/**
 * @fileoverview Tool: imf_query_dataset — query a dataflow by dimension key over a time range.
 * Key codes are trimmed, cleared of empty and repeated + members, and resolved
 * against the DSD codelists before the fetch, so a misspelled or misplaced code
 * fails with nearby codes instead of reading as missing coverage.
 * Periods are compared as the date spans they name, so a bound coarser than the
 * observation frequency covers every sub-period inside it. A key resolving to
 * several series carries each one's own unit/scale/decimals and reference
 * period, inline and on the canvas. Both response surfaces carry the selected
 * series. A requested series of a + key that came back empty is named with its
 * reason, and attributes a failed recovery request left null are disclosed.
 * Large result sets spill to DataCanvas for SQL analysis and return a preview
 * bounded by count: the first 20 series and at most 100 observations. Inline
 * results carry the entire selection.
 * @module mcp-server/tools/definitions/imf-query-dataset.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema, type ColumnSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { idGenerator } from '@cyanheads/mcp-ts-core/utils';
import { areLimitsClamped } from '@/config/server-config.js';
import { applyCountCap, countInput } from '@/mcp-server/count-limit.js';
import { foldWholeKeys, nearestCodes, resolveCode } from '@/mcp-server/dataset-key.js';
import { requiresLiteralLabel, tableCell } from '@/mcp-server/markdown-table.js';
import {
  DEFAULT_MISSING_SERIES_LIMIT,
  findMissingSeries,
  formatMissingSeries,
  MAX_MISSING_SERIES_LIMIT,
  type MissingSeries,
  observedRange,
} from '@/mcp-server/missing-series.js';
import {
  blankAsUnset,
  blankAsUnsetBoolean,
  blankAsUnsetNumber,
} from '@/mcp-server/optional-input.js';
import { codeLabelSchema, seriesCodeLabels } from '@/mcp-server/series-code-labels.js';
import { getCanvas } from '@/services/canvas/canvas-accessor.js';
import { getImfSdmxService } from '@/services/imf-sdmx/imf-sdmx-service.js';
import { type PeriodSpan, periodSpan } from '@/services/imf-sdmx/time-period.js';
import type {
  AvailabilityResult,
  GroupedSeriesAttribute,
  Observation,
  SeriesAttributes,
  UnresolvedGroupAttributes,
} from '@/services/imf-sdmx/types.js';
import { isWeoDataflow, WEO_GROUP_ATTRIBUTES } from '@/services/imf-sdmx/weo-attributes.js';

const weoFields = {
  latest_actual_annual_data: z
    .string()
    .nullable()
    .optional()
    .describe(
      'Latest actual annual data period as published by WEO, including fiscal-year notation. Null when unknown.',
    ),
  base_year: z
    .string()
    .nullable()
    .optional()
    .describe(
      'Base year as published for this WEO series, including fiscal-year notation. Null when unknown.',
    ),
  country_update_date: z
    .string()
    .nullable()
    .optional()
    .describe('Country update date as published by WEO. Null when unknown.'),
  methodology_notes: z
    .string()
    .nullable()
    .optional()
    .describe('Full WEO methodology text when requested. Null when unknown.'),
};

function weoMetadata(attributes: SeriesAttributes | undefined, includeNotes: boolean) {
  return {
    latest_actual_annual_data: attributes?.latest_actual_annual_data ?? null,
    base_year: attributes?.base_year ?? null,
    country_update_date: attributes?.country_update_date ?? null,
    ...(includeNotes ? { methodology_notes: attributes?.methodology_notes ?? null } : {}),
  };
}

/**
 * The notice for a query whose release metadata the portal refused to name
 * (`releaseMetadataRefused`): a null here is then unknown, not unpublished.
 */
function releaseMetadataRefusedNotice(includeNotes: boolean): string {
  const fields = includeNotes
    ? 'publication_date, update_date and dataset_methodology_notes'
    : 'publication_date and update_date';
  return `The IMF portal refused the request for this dataflow's release metadata, so it could not be read: ${fields} are null here but may be published. The observations are unaffected.`;
}

/** Serialized result size above which auto mode attempts to stage on DataCanvas. */
const AUTO_STAGE_THRESHOLD_CHARS = 100_000;

/** Framework-style random suffix for explicitly registered IMF canvas tables. */
const TABLE_NAME_CHARS = '0123456789abcdef';

/** IMF SDMX 3.0 data portal base URL — used to construct per-dataflow attribution links. */
const IMF_DATA_PORTAL = 'https://data.imf.org/';

/**
 * How a scale of `"0"` reads in formatted text. Scale is the power of ten the
 * IMF publishes a series in, and values already arrive in base units, so `"0"`
 * says only that the series is published in units. A bare `0` beside a value
 * reads as a quantity — as an observation of zero — so it is named instead,
 * and the formatted channel still says what the structured one does.
 */
const PUBLISHED_IN_UNITS = 'published in units';

/**
 * The preview a staged result carries, bounded by count rather than by the
 * response budget: `series_metadata` lists the first STAGED_PREVIEW_SERIES
 * series in result order, and `observations` holds the first
 * STAGED_PREVIEW_OBSERVATIONS rows, ending before the first row of a series the
 * list leaves out, so every inline row has its entry. The staged table holds
 * every series' attributes on its rows, so the inventory stays reachable through
 * it, and `series_count` says how many there are when the list is cut. A
 * staged reply is then bounded by design, never cut to fit: WEO `*.*.A` with
 * `last_n_observations: 1` (8,199 series) stages instead of failing.
 */
const STAGED_PREVIEW_SERIES = 20;
const STAGED_PREVIEW_OBSERVATIONS = 100;

/**
 * Render a scale attribute for a reader as the publication magnitude it names:
 * null stays absent, `"0"` is units, and any other code N is units of 10^N.
 * The code is a power of ten already applied to the value, never a factor
 * still to apply, and the value column header says base units beside it.
 */
function scaleLabel(scale: string | null): string | null {
  if (scale == null) return null;
  return scale === '0' ? PUBLISHED_IN_UNITS : `${PUBLISHED_IN_UNITS} of 10^${scale}`;
}

/** The Period line's value: a range for both bounds, and a lone bound named as the one it is. */
function periodLabel(start: string | undefined, end: string | undefined): string | undefined {
  if (start && end) return `${start} – ${end}`;
  if (start) return `from ${start}`;
  if (end) return `through ${end}`;
  return undefined;
}

/** One `DIM: codes` clause per dimension, stating how many of how many when the listing is capped. */
function describeCoverage(availableCodes: AvailabilityResult['available_codes']): string {
  return Object.entries(availableCodes)
    .map(([dim, { codes, count }]) =>
      count > codes.length
        ? `${dim}: ${codes.length} of ${count} codes with data shown (${codes.join(', ')})`
        : `${dim}: ${codes.join(', ')}`,
    )
    .join('; ');
}

/**
 * Statuses that say only that a value is not available, compared lowercased.
 * The catalog spells the marker `NA` (`GFS_SOEF`, `FAS`), `n.a.` (`CPI`) and
 * `na` (`FSIBSIS`); a null value already says as much.
 */
const NOT_AVAILABLE_STATUSES = new Set(['na', 'n.a.']);

/**
 * A null value carrying no status, or only a not-available marker, is padding:
 * calendar-padded series carry these for periods before data starts. Any other
 * status on a null value (`C`, `T`, `/temporarily removed …`) says something the
 * null does not, so that row is kept.
 */
function isNullPadding(obs: Observation): boolean {
  return (
    obs.value === null &&
    (obs.status === null || NOT_AVAILABLE_STATUSES.has(obs.status.toLowerCase()))
  );
}

/**
 * Largest `last_n_observations` accepted when `IMF_CLAMP_LIMITS=false`. It is
 * never a cap: N selects, and one past a series' length returns the series
 * whole, so by default any whole number from 1 is accepted as given.
 */
const STRICT_MAX_LAST_N_OBSERVATIONS = 1_000_000;

/** The missing-series page cap as descriptions print it. */
const MISSING_SERIES_CAP_TEXT = MAX_MISSING_SERIES_LIMIT.toLocaleString('en-US');

/**
 * Whether a `lastNObservations` response may be missing real rows. The portal
 * counts null padding toward N, so only a series that came back with N cells,
 * padding among them, can have real observations the response left out; a
 * series that came back shorter than N came back whole.
 */
function paddingHidesRows(observations: Observation[], n: number): boolean {
  const cells = new Map<string, { count: number; padded: boolean }>();
  for (const obs of observations) {
    const series = cells.get(obs.series_key) ?? { count: 0, padded: false };
    series.count++;
    series.padded ||= isNullPadding(obs);
    cells.set(obs.series_key, series);
  }
  return [...cells.values()].some((series) => series.padded && series.count >= n);
}

/**
 * Each series' last `n` observations, in their original order. Rows arrive
 * ordered by the dates each period spans, earliest first, so a series' last
 * rows here are its latest periods.
 */
function lastNPerSeries(observations: Observation[], n: number): Observation[] {
  const taken = new Map<string, number>();
  const selected = observations.toReversed().filter((obs) => {
    const count = taken.get(obs.series_key) ?? 0;
    taken.set(obs.series_key, count + 1);
    return count < n;
  });
  return selected.reverse();
}

/** A key code missing from its position's codelist, as `invalid_key_code` reports it. */
interface InvalidKeyCode {
  /** Another dimension whose codelist holds the code, when one does. */
  belongsTo?: string;
  code: string;
  dimension: string;
  /** One-based key position. */
  position: number;
  suggestions: string[];
}

/** One rejected code as the error message names it, with its correction when there is one. */
function describeInvalidCode({
  belongsTo,
  code,
  dimension,
  position,
  suggestions,
}: InvalidKeyCode): string {
  const notes = [
    ...(belongsTo ? [`belongs to ${belongsTo}, not ${dimension}`] : []),
    ...(suggestions.length > 0 ? [`nearest ${dimension} codes: ${suggestions.join(', ')}`] : []),
  ];
  const detail =
    notes.length > 0
      ? notes.join(' — ')
      : `no close match; page the ${dimension} codes with imf_get_database (dimension_id=${dimension}, codelist_filter)`;
  return `position ${position} (${dimension}) '${code}' — ${detail}`;
}

/** Members dropped from one key position: how many were empty, how many repeated a code. */
interface DroppedAtPosition {
  dimension: string;
  duplicate: number;
  empty: number;
  index: number;
}

/** The dropped-member notice text: one entry per position that lost a member, then the key queried. */
function droppedMembersNotice(positions: DroppedAtPosition[], key: string): string {
  const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  const entries = positions.map(({ dimension, duplicate, empty, index }) => {
    const counts = [
      ...(empty > 0 ? [plural(empty, 'empty + member')] : []),
      ...(duplicate > 0 ? [plural(duplicate, 'duplicate + member')] : []),
    ];
    return `position ${index + 1} (${dimension}): ${counts.join(', ')}`;
  });
  return `Dropped from the key before the query — ${entries.join('; ')}. Queried as ${key}.`;
}

/**
 * The notice for + members dropped from the key, or undefined when none were:
 * per position, how many members were empty and how many repeated a code
 * already listed, and the key that was queried instead. `sent` holds each
 * position's trimmed members as given, `kept` the ones queried, and
 * `dimensions` each position's dimension id.
 */
function describeDroppedMembers(
  sent: string[][],
  kept: string[][],
  dimensions: readonly { id: string }[],
  key: string,
): string | undefined {
  const dropped = sent.flatMap((members, index) => {
    const empty = members.filter((member) => member === '').length;
    const duplicate = members.length - empty - (kept[index]?.length ?? 0);
    const dimension = dimensions[index]?.id ?? 'unknown';
    return empty > 0 || duplicate > 0 ? [{ dimension, duplicate, empty, index }] : [];
  });
  if (dropped.length === 0) return;
  return droppedMembersNotice(dropped, key);
}

/** The notice for observations whose period label the range filter could not read. */
function unparseablePeriodNotice(count: number, samples: string[]): string {
  return (
    `${count} observation(s) carry a period label this tool cannot parse (${samples.join(', ')}), ` +
    'so start_period/end_period were not applied to them and they are returned unfiltered.'
  );
}

/**
 * Return true if an observation's own period overlaps the requested window.
 *
 * Overlap rather than containment: each bound expands to its inclusive edge
 * (start to its first date, end to its last), and an observation is kept when
 * any part of the period it names falls inside. That is what makes a bound
 * coarser than the data inclusive — `end_period: "2023"` keeps `2023-M12` and
 * `2023-Q4` — and it treats a bound finer than the data the same way instead of
 * silently dropping the observation that straddles it.
 */
function periodInRange(
  timePeriod: string,
  start: PeriodSpan | null | undefined,
  end: PeriodSpan | null | undefined,
): boolean {
  if (!start && !end) return true;
  const span = periodSpan(timePeriod);
  if (!span) return true; // unrecognized format — don't filter
  if (start && span.hi < start.lo) return false;
  if (end && span.lo > end.hi) return false;
  return true;
}

/** A failed attribute recovery, as `unresolved_attributes` reports it. */
interface UnresolvedAttributes {
  concepts: GroupedSeriesAttribute[];
  guidance: string;
  series_count: number;
}

/**
 * What to do about attributes the recovery request failed to bring back: retry,
 * or query a key with a `*` — the shape the portal answers with them filled —
 * naming the probe's own widened key when one was built.
 */
function unresolvedGuidance({
  concepts,
  widenedKey,
  widenedDimension,
}: UnresolvedGroupAttributes): string {
  const names = concepts.join(', ');
  const failed = `The request that recovers ${names} for this + key failed, so a null ${concepts.join(' or ')} here does not mean the dataflow publishes none.`;
  return widenedKey
    ? `${failed} Retry the query, or query key ${widenedKey} instead: the portal reports ${names} for it, and it matches every ${widenedDimension} code, so keep only the series requested here.`
    : `${failed} Retry the query, or put * in place of the codes at one key position: the portal reports ${names} for a key with a *, and it then matches every code there, so keep only the series requested here.`;
}

interface SeriesMetadata extends SeriesAttributes {
  series_key: string;
}

/** Domain result fields consumed by the formatter and automatic staging measurement. */
interface QueryDatasetResult {
  canvas_id?: string;
  code_labels: Array<z.infer<typeof codeLabelSchema>>;
  codes_table_name?: string | undefined;
  dataflow_id: string;
  dataset_methodology_notes?: string | null | undefined;
  end_period?: string;
  key: string;
  last_n_observations?: number;
  missing_series?: MissingSeries[];
  missing_series_count?: number;
  missing_series_next_offset?: number;
  observation_count: number;
  observations: Observation[];
  publication_date: string | null;
  retrieval_guidance?: string;
  series_attributes: SeriesAttributes;
  /** Distinct series in the result, present only when a staged `series_metadata` is cut. */
  series_count?: number;
  series_metadata?: SeriesMetadata[];
  source: string;
  staged: boolean;
  start_period?: string;
  table_name?: string;
  truncated: boolean;
  unresolved_attributes?: UnresolvedAttributes;
  update_date: string | null;
}

/**
 * The series-attribute table: one row per distinct combination of unit, scale,
 * decimals, and — when any entry carries one — reference period, in order of
 * first appearance, listing every series key that has it. A null fact is `—`,
 * never dropped. Each key costs its own text plus a separator inside a shared
 * row, against a whole row of four cells before, so grouping is what lets a
 * `*` key's full inventory fit beside its observations.
 */
function seriesAttributeTable(entries: SeriesMetadata[], withReferencePeriod: boolean): string[] {
  const rows = new Map<string, { cells: string; keys: string[] }>();
  for (const entry of entries) {
    const facts = [
      tableCell(entry.unit),
      tableCell(scaleLabel(entry.scale)),
      entry.decimals ?? '—',
      ...(withReferencePeriod ? [tableCell(entry.reference_period ?? null)] : []),
    ].join(' | ');
    const row = rows.get(facts) ?? { cells: facts, keys: [] };
    row.keys.push(tableCell(entry.series_key));
    rows.set(facts, row);
  }
  return [
    withReferencePeriod
      ? '| Unit | Scale | Decimals | Reference Period | Series |'
      : '| Unit | Scale | Decimals | Series |',
    withReferencePeriod
      ? '|:-----|:------|---------:|:-----------------|:-------|'
      : '|:-----|:------|---------:|:-------|',
    ...[...rows.values()].map(({ cells, keys }) => `| ${cells} | ${keys.join(', ')} |`),
  ];
}

/** Render the delivered series, observations, and labels. */
function formatQueryDataset(result: QueryDatasetResult) {
  // A table cell cannot preserve literal line breaks or leading/trailing spaces.
  const requiresJson = (value: string | null | undefined) =>
    value != null && (/[\r\n\t]/.test(value) || value.trim() !== value);
  if (
    result.code_labels?.some(({ dimension, code }) => [dimension, code].some(requiresJson)) ||
    result.observations.some(({ series_key, time_period, status, reference_period }) =>
      [series_key, time_period, status, reference_period].some(requiresJson),
    ) ||
    [result.series_attributes, ...(result.series_metadata ?? [])].some(
      ({ unit, scale, reference_period }) => [unit, scale, reference_period].some(requiresJson),
    )
  ) {
    return [
      { type: 'text' as const, text: `\`\`\`json\n${JSON.stringify(result, null, 2)}\n\`\`\`` },
    ];
  }
  return [{ type: 'text' as const, text: renderQueryDataset(result) }];
}

function renderQueryDataset(result: QueryDatasetResult): string {
  const lines: string[] = [];
  lines.push(`## IMF Data: ${result.dataflow_id} — \`${result.key}\``);
  lines.push(
    `**Publication date:** ${tableCell(result.publication_date)} | **Update date:** ${tableCell(result.update_date)}`,
  );

  const period = periodLabel(result.start_period, result.end_period);
  if (period) lines.push(`**Period:** ${period}`);
  if (result.last_n_observations !== undefined) {
    lines.push(`**Last observations:** ${result.last_n_observations} per series`);
  }

  const { unit, scale, decimals, reference_period } = result.series_attributes;
  const primaryMeta = [
    unit != null ? tableCell(unit) : null,
    scaleLabel(scale),
    decimals != null ? `${decimals} decimals` : null,
    reference_period != null ? `reference period ${tableCell(reference_period)}` : null,
  ]
    .filter(Boolean)
    .join(' | ');

  if (result.series_metadata) {
    const total = result.series_count ?? result.series_metadata.length;
    const shown = result.series_metadata;
    const rest = `the rest: imf_dataframe_query on table ${result.table_name}, whose rows carry each series' attributes`;
    lines.push(
      shown.length < total
        ? `\n**Series attributes** — ${shown.length} of ${total} series shown; ${rest}\n`
        : '\n**Series attributes** — one row per combination, naming every series that has it\n',
    );
    lines.push(
      ...seriesAttributeTable(
        shown,
        result.series_metadata.some((entry) => entry.reference_period != null),
      ),
    );
    // Either way a blank line ends the table: a line straight after it reads as one more row.
    lines.push(
      primaryMeta
        ? `\n\`series_attributes\` describes the first series, ${tableCell(result.series_metadata[0]?.series_key ?? '')}: ${primaryMeta}\n`
        : '',
    );
  } else if (primaryMeta) {
    lines.push(`**Series:** ${primaryMeta}`);
  }

  if (result.dataset_methodology_notes !== undefined) {
    const { dataset_methodology_notes } = result;
    lines.push(
      '\n**Dataset methodology notes**\n',
      '```json',
      JSON.stringify({ dataset_methodology_notes }, null, 2),
      '```',
    );
  }

  // Only a WEO series carries these fields, null or not.
  if (result.series_attributes.latest_actual_annual_data !== undefined) {
    const primary = weoMetadata(
      result.series_attributes,
      result.series_attributes.methodology_notes !== undefined,
    );
    const series = result.series_metadata?.map(({ series_key, ...attrs }) => ({
      series_key,
      ...weoMetadata(attrs, attrs.methodology_notes !== undefined),
    }));
    const values = series ? { series_attributes: primary, series_metadata: series } : primary;
    lines.push('\n**WEO series metadata**\n', '```json', JSON.stringify(values, null, 2), '```');
  }

  lines.push(
    `**Observations:** ${result.observation_count} | **Staged:** ${result.staged} | **Truncated:** ${result.truncated}`,
  );

  if (result.missing_series && result.missing_series_count !== undefined) {
    lines.push(
      ...formatMissingSeries(
        result.missing_series,
        result.missing_series_count,
        result.missing_series_next_offset,
      ),
    );
  }

  if (result.unresolved_attributes) {
    const { concepts, series_count, guidance } = result.unresolved_attributes;
    lines.push(
      `\n**Attributes not recovered:** ${concepts.join(', ')} — null on ${series_count} series. ${guidance}`,
    );
  }

  if (result.staged) {
    lines.push(
      `\n> Full dataset staged on canvas${result.truncated ? '; inline observations are a preview' : '; every observation also fits inline'}.` +
        `\n> **Canvas ID:** \`${result.canvas_id}\`` +
        `\n> **Table:** \`${result.table_name}\`` +
        `\n> **Code table:** \`${result.codes_table_name}\``,
    );
  }

  if (result.observations.length > 0) {
    const withReferencePeriod = result.observations.some((obs) => obs.reference_period != null);
    lines.push(
      withReferencePeriod
        ? '\n| Series Key | Time Period | Value (base units) | Status | Reference Period |'
        : '\n| Series Key | Time Period | Value (base units) | Status |',
    );
    lines.push(
      withReferencePeriod
        ? '|:-----------|:------------|-------------------:|:-------|:-----------------|'
        : '|:-----------|:------------|-------------------:|:-------|',
    );
    for (const obs of result.observations) {
      const val = obs.value != null ? obs.value.toString() : '—';
      const referencePeriod = withReferencePeriod
        ? ` ${tableCell(obs.reference_period ?? null)} |`
        : '';
      lines.push(
        `| ${tableCell(obs.series_key)} | ${tableCell(obs.time_period)} | ${val} | ${tableCell(obs.status)} |${referencePeriod}`,
      );
    }
  }

  if (result.code_labels?.some(({ name }) => requiresLiteralLabel(name))) {
    lines.push(
      `\n**Code labels**\n\n\`\`\`json\n${JSON.stringify({ code_labels: result.code_labels }, null, 2)}\n\`\`\``,
    );
  } else if (result.code_labels?.length) {
    lines.push('\n| Dimension | Code | Name |', '|:----------|:-----|:-----|');
    for (const { dimension, code, name } of result.code_labels) {
      lines.push(`| ${tableCell(dimension)} | ${tableCell(code)} | ${tableCell(name)} |`);
    }
  }

  lines.push(`\n_${result.source}_`);
  if (result.retrieval_guidance) lines.push(`\n> ${result.retrieval_guidance}`);

  return lines.join('\n');
}

/**
 * Measure the exact success envelope mcp-ts-core emits, less the missing-series
 * page: validated domain output in structuredContent, formatter blocks in
 * content[], and the optional notice enrichment as both a merged field and a
 * trailer block. Staging cannot shrink that page, and its size is the caller's
 * choice, so counting it would stage a small result for a long list.
 * A contract boundary test locks this to runToolContract's production shape.
 */
function serializedResultChars(result: QueryDatasetResult, notice?: string): number {
  const { missing_series, missing_series_count, missing_series_next_offset, ...measured } = result;
  const content = formatQueryDataset(measured);
  return JSON.stringify({
    structuredContent: { ...measured, ...(notice ? { notice } : {}) },
    content: notice ? [...content, { type: 'text' as const, text: `\n\n> ${notice}` }] : content,
  }).length;
}

/**
 * A staged result's inline observations (see STAGED_PREVIEW_SERIES): the first
 * STAGED_PREVIEW_OBSERVATIONS rows in result order, ending before the first row
 * of a series outside `listed`.
 */
function stagedPreview(observations: Observation[], listed: ReadonlySet<string>): Observation[] {
  const preview: Observation[] = [];
  for (const obs of observations) {
    if (preview.length === STAGED_PREVIEW_OBSERVATIONS || !listed.has(obs.series_key)) break;
    preview.push(obs);
  }
  return preview;
}

export const imfQueryDataset = tool('imf_query_dataset', {
  description:
    'Query an IMF SDMX dataflow by dimension key over a time range. ' +
    'Returns observations with time_period, value, and status, plus the unit, scale, and ' +
    'decimals of each series — a key resolving to several series carries one entry per series ' +
    'in series_metadata, since unit and scale differ between them. ' +
    'An index series also carries the reference_period it is based on (e.g. 2010A, 2010=100) exactly as published, ' +
    'on the series and, where the dataflow publishes one per observation, on each observation. ' +
    'publication_date and update_date identify the release the values come from, since a dataflow and its vintages (COFER, COFER_2025_OCT_VINTAGE) can publish different values for one period. ' +
    'Requires imf_get_database first to obtain the correct key_format and valid dimension codes. ' +
    'Economy codes depend on the dimension: ISO 3-letter on COUNTRY, COUNTERPART_COUNTRY and JURISDICTION (USA, GBR, DEU — not US, GB, DE), 2-letter on REF_AREA and COUNTERPART_AREA (US in NA_MAIN and SDG). ' +
    'Key format: dot-separated codes in DSD keyPosition order (e.g. USA.NGDP_RPCH.A for WEO). ' +
    'Every position must carry a code: use + to combine codes (e.g. USA+GBR.NGDP_RPCH.A) ' +
    'and * to match every code at a position (e.g. *.NGDP_RPCH.A for all countries); * stands alone and cannot join a + list. ' +
    "Codes are matched case-insensitively and checked against each dimension's codelist before the query — " +
    'an unknown code is rejected with the nearest valid codes. ' +
    'Codelists from imf_get_database enumerate the code universe, not actual coverage — ' +
    'valid codes can still return no_data if the combination has no series. ' +
    'When a + key returns data for some requested series and none for others, missing_series names the empty ones, ' +
    `${DEFAULT_MISSING_SERIES_LIMIT} by default and paged with missing_series_limit and missing_series_offset, each with the reason a query for it alone gives (no_data or no_data_in_range). ` +
    'When the extra request that recovers the unit, scale, or decimals a + key suppresses fails, ' +
    'unresolved_attributes names them and how to get them. ' +
    'start_period and end_period must be valid period strings (YYYY, YYYY-SN, YYYY-QN, ' +
    'YYYY-MM, or a calendar-valid YYYY-MM-DD) with start_period no later than end_period; malformed or ' +
    'reversed ranges are rejected. ' +
    'A bound covers the whole period it names, so end_period 2023 includes 2023-M12 and 2023-Q4. ' +
    "last_n_observations keeps each series' last N observations — 1 is each series' latest value, " +
    'the cheap way to ask many countries for their latest figure. ' +
    'Values are in base units everywhere, staged canvas rows included: scale is the power of ten the IMF ' +
    'publishes a series in (value / 10^scale is the published figure), never a factor still to apply. ' +
    'With DataCanvas enabled (CANVAS_PROVIDER_TYPE=duckdb), auto mode stages results over 100,000 serialized characters, not counting missing_series, and previews the first 20 series and at most 100 observations. ' +
    'Use imf_dataframe_describe before imf_dataframe_query for SQL analysis. Inline results are complete, including when auto mode reaches the canvas cap. ' +
    'code_labels names the IMF codes in all inline series or the staged preview, and a staged lookup table holds the full dictionary.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  input: z.object({
    dataflow_id: z
      .string()
      .describe(
        'Dataflow identifier from imf_list_databases, e.g. WEO, BOP, CPI. ' +
          'Matched case-insensitively; the response echoes the catalog spelling.',
      ),
    agency_id: blankAsUnset(z.string().optional()).describe(
      'Agency ID, e.g. IMF.RES or IMF.STA, matched case-insensitively. Auto-detected from dataflow list when omitted.',
    ),
    version: blankAsUnset(z.string().optional()).describe(
      'Dataflow version, e.g. 9.0.0. Auto-detected from dataflow list when omitted.',
    ),
    key: z
      .string()
      .describe(
        'Dot-separated dimension codes in DSD keyPosition order. ' +
          'Call imf_get_database to get key_format and valid codes first. ' +
          'Use + to combine codes at one position (e.g. USA+GBR.NGDP_RPCH.A). ' +
          'Whole series keys joined with + are folded when one key selects exactly those combinations. ' +
          'Use * to match every code at a position — *.NGDP_RPCH.A returns the ' +
          'indicator for all countries, and CAN.*.A every indicator for Canada. ' +
          'Every position needs a code or a *; an empty segment (USA..A) is rejected. ' +
          'A * stands alone at its position — combined with other codes (USA+*) it is rejected. ' +
          'Codes are trimmed and matched case-insensitively (usa resolves to USA), empty and repeated + members are dropped ' +
          '(USA++GBR+USA is queried as USA+GBR, and notice says so), and the response echoes the canonical key. ' +
          "A code missing from its dimension's codelist is rejected before the query, naming the nearest valid codes. " +
          'The portal limits the request URL, so a + list of a few hundred codes is rejected as too long — use * there, or split the codes across calls. ' +
          "Economy codes are the ones the dimension's codelist holds: on COUNTRY, USA not US, GBR not GB, DEU not DE; on REF_AREA and COUNTERPART_AREA, the 2-letter code, so NA_MAIN takes AE, not ARE.",
      ),
    start_period: blankAsUnset(z.string().trim().optional()).describe(
      'Start of time range (inclusive). Accepts any of YYYY (annual), ' +
        'YYYY-SN (semi-annual, e.g. 2023-S1), YYYY-QN (quarterly, e.g. 2023-Q1), ' +
        'YYYY-MM (monthly), or a calendar-valid YYYY-MM-DD (daily), whatever the ' +
        "dataflow's frequency. The bound covers the whole period it names, so " +
        'start_period 2023 admits 2023-M01 and 2023-Q1. ' +
        'Observations before this period are excluded from the result.',
    ),
    end_period: blankAsUnset(z.string().trim().optional()).describe(
      'End of time range (inclusive). Same formats as start_period, and must not ' +
        'be earlier than it. The bound covers the whole period it names, so ' +
        'end_period 2023 admits 2023-M12 and 2023-Q4. ' +
        'Observations after this period are excluded from the result.',
    ),
    include_methodology_notes: blankAsUnsetBoolean(z.boolean().optional()).describe(
      'Include the full published methodology notes: the note on the dataset as a whole in dataset_methodology_notes and, for WEO (current and vintage editions), the note on each series in methodology_notes. Omit to leave notes out.',
    ),
    last_n_observations: blankAsUnsetNumber(
      countInput(STRICT_MAX_LAST_N_OBSERVATIONS).optional(),
    ).describe(
      `Keep only each series' last N observations, a whole number from 1${areLimitsClamped() ? '' : ` to ${STRICT_MAX_LAST_N_OBSERVATIONS.toLocaleString('en-US')}`}; 1 returns each series' latest value. ` +
        'Latest is per series: series end at different periods, and a WEO series ends in its projection years (e.g. 2031), ' +
        'so set end_period to stop at a past year. With start_period or end_period, the last N inside that range. ' +
        'A series with fewer than N observations is returned whole. Omit to return every observation.',
    ),
    missing_series_limit: blankAsUnsetNumber(
      countInput(MAX_MISSING_SERIES_LIMIT).default(DEFAULT_MISSING_SERIES_LIMIT),
    ).describe(
      areLimitsClamped()
        ? `Entries of missing_series to return. Default ${DEFAULT_MISSING_SERIES_LIMIT}; one call returns at most ${MISSING_SERIES_CAP_TEXT}, so a larger value returns ${MISSING_SERIES_CAP_TEXT} and echoes missing_series_requested_limit and missing_series_applied_limit. Each further page repeats the query, so to read a long list set this to missing_series_count. It changes neither the observations nor whether the result is staged.`
        : `Entries of missing_series to return, from 1 to ${MISSING_SERIES_CAP_TEXT}. Default ${DEFAULT_MISSING_SERIES_LIMIT}. Each further page repeats the query, so to read a long list set this to missing_series_count, or to ${MISSING_SERIES_CAP_TEXT} when there are more. It changes neither the observations nor whether the result is staged.`,
    ),
    missing_series_offset: blankAsUnsetNumber(z.number().int().min(0).default(0)).describe(
      'Missing series to skip, in key order, before the first missing_series entry. Default 0. Pass missing_series_next_offset with the same query to read the next page.',
    ),
    canvas_id: blankAsUnset(CanvasIdSchema.optional()).describe(
      'Existing canvas ID to accumulate results into across multiple queries. ' +
        'This selects the destination only; it does not force staging. Use output_mode="canvas" to stage an under-budget result. ' +
        'A canvas_id that has expired fails as canvas_not_found once the result is staged: omit it to stage onto a fresh canvas. ' +
        'At the canvas cap only a canvas_id you hold can stage; omitted there, auto mode returns the result inline and output_mode="canvas" fails as canvas_capacity_exhausted.',
    ),
    output_mode: blankAsUnset(z.enum(['auto', 'canvas']).default('auto')).describe(
      'Result placement. auto stages results over the placement threshold when DataCanvas has room; otherwise returns the complete result inline. ' +
        'canvas explicitly stages the full result, using canvas_id when supplied or allocating a fresh canvas.',
    ),
  }),
  output: z.object({
    dataflow_id: z
      .string()
      .describe('Dataflow identifier that was queried, in its catalog spelling, e.g. WEO.'),
    key: z
      .string()
      .describe(
        'Dimension key used in the query, trimmed and with each code in its codelist spelling, e.g. USA.NGDP_RPCH.A.',
      ),
    start_period: z
      .string()
      .optional()
      .describe('Earliest period covered; absent when the full available range was used.'),
    end_period: z
      .string()
      .optional()
      .describe('Latest period covered; absent when the full available range was used.'),
    last_n_observations: z
      .number()
      .optional()
      .describe(
        "The last_n_observations input, echoed when set: observations holds each series' last N in the range. Absent when every observation was returned.",
      ),
    observations: z
      .array(
        z
          .object({
            series_key: z
              .string()
              .describe(
                'Dot-separated dimension codes identifying this series, e.g. USA.NGDP_RPCH.A. ' +
                  'Matches the single-country equivalent of the query key — useful when a query covers multiple countries.',
              ),
            time_period: z
              .string()
              .describe(
                'Time label as emitted by the upstream API. Annual: YYYY (e.g. 2023). ' +
                  'Semi-annual: YYYY-SN (e.g. 2023-S1). Quarterly: YYYY-QN (e.g. 2023-Q1). ' +
                  'Monthly: YYYY-MNN (e.g. 2023-M01, not YYYY-MM). Daily: YYYY-MM-DD (e.g. 2023-01-05). ' +
                  'Every one of these is also accepted as a start_period/end_period bound, ' +
                  'so a label from this field can be passed straight back in.',
              ),
            value: z
              .number()
              .nullable()
              .describe(
                'Observation value in base units, e.g. 29298025000000 for US GDP of $29.3 trillion; null when missing. ' +
                  "The series' scale is already reflected in it: never apply scale to this value.",
              ),
            status: z
              .string()
              .nullable()
              .describe(
                'Observation status flag exactly as the dataflow publishes it, e.g. A, T, B, C, or NA; ' +
                  'null when the observation carries none. The flags are not a shared vocabulary across dataflows. ' +
                  'A null value with no status, or whose only status is the not-available marker NA or n.a. (any letter case), is omitted as padding; ' +
                  'a null value with any other status is returned.',
              ),
            reference_period: z
              .string()
              .optional()
              .describe(
                "This observation's own reference (base) period, exactly as published, e.g. 2010A or 2010M1. " +
                  'Present only when the observation carries one (CPI and GS_LEPM publish it); where the series-level value reads Multiple, it varies by observation. ' +
                  'Never filled in from the series.',
              ),
          })
          .describe('A single time-series observation.'),
      )
      .describe(
        'Inline observations, ordered by the dates each period spans, earliest first: by first date, and on the same first date the shorter period first (2023-M01, 2023-Q1, 2023-S1, 2023). When truncated=true this is a prefix of that order — on a staged result at most the first 100 rows, ending before the first row of a series series_metadata does not list. Inline results always include all selected observations. observation_count remains the full count.',
      ),
    code_labels: z
      .array(codeLabelSchema)
      .describe(
        'Labels for every distinct dimension/code pair in the selected series, or the preview series when staged.',
      ),
    publication_date: z
      .string()
      .nullable()
      .describe(
        'When the IMF published the release these observations come from, exactly as published: a UTC timestamp, e.g. 2026-09-30T13:00:00Z. ' +
          'Null when the dataflow publishes none, or when notice says the release metadata could not be read.',
      ),
    update_date: z
      .string()
      .nullable()
      .describe(
        "The IMF's update date for the dataset these observations come from, in the form of publication_date. Null when the dataflow publishes none, whether or not it has a publication_date, or when notice says the release metadata could not be read. The two are equal on some dataflows.",
      ),
    dataset_methodology_notes: z
      .string()
      .nullable()
      .optional()
      .describe(
        'The full English note the IMF attaches to the dataset as a whole, which can explain a revision or a break between releases. Present only with include_methodology_notes. ' +
          'Null when the dataset carries no note of its own: some dataflows attach notes to each country instead (QNEA, ANEA), which this field does not cover. ' +
          'Also null when notice says the release metadata could not be read.',
      ),
    series_attributes: z
      .object({
        ...weoFields,
        unit: z
          .string()
          .nullable()
          .describe(
            'Unit of measure as the upstream code, e.g. PT (percent), USD, XDC (domestic currency), NUM (count). ' +
              'Null when the response carries no unit for the series — many dataflows publish none.',
          ),
        scale: z
          .string()
          .nullable()
          .describe(
            'Power of ten the IMF publishes this series in, as the upstream code: "9" is billions, "6" millions, "0" units. ' +
              'Observation values are already in base units, so the published figure is value / 10^scale.',
          ),
        decimals: z.number().nullable().describe('Number of decimal places shown.'),
        reference_period: z
          .string()
          .optional()
          .describe(
            'Reference (base) period of an index series, exactly as published: free text such as 2010A, 2016M12, 2010=100, or Multiple ' +
              '(the observations carry their own). Present only when the series carries one; never parsed as a time_period.',
          ),
      })
      .describe(
        'Attributes of the first series in the result — the same series as series_metadata[0]. ' +
          'A key with + or * resolves to several series whose scale and unit differ, and this ' +
          'field describes only the first of them: read series_metadata for the rest, and never ' +
          'apply these values to another series_key.',
      ),
    series_metadata: z
      .array(
        z
          .object({
            ...weoFields,
            series_key: z
              .string()
              .describe('Series these attributes belong to, matching observations[].series_key.'),
            unit: z
              .string()
              .nullable()
              .describe(
                'Unit of measure for this series as the upstream code, e.g. PT (percent), USD, ' +
                  'XDC (domestic currency). Null when the response carries none for it.',
              ),
            scale: z
              .string()
              .nullable()
              .describe(
                'Power of ten the IMF publishes this series in, as the upstream code: "9" is billions, "0" units. ' +
                  "This series' observation values are already in base units.",
              ),
            decimals: z
              .number()
              .nullable()
              .describe('Number of decimal places shown for this series.'),
            reference_period: z
              .string()
              .optional()
              .describe(
                "This series' reference (base) period, exactly as published, e.g. 2010A or 2010=100. " +
                  'Present only when the series carries one.',
              ),
          })
          .describe('Unit, scale, decimals, and reference period for one series in the result.'),
      )
      .optional()
      .describe(
        'Per-series attributes, one entry per distinct series_key in the result, in order of first appearance in observations. Present only ' +
          'when the query resolved to more than one series; a single-series query carries its ' +
          'values in series_attributes instead. A staged result lists its first 20 series only: series_count is then present with the total, ' +
          "and the staged table's rows carry every series' attributes. Unit and scale differ across series in one query — " +
          'WEO NGDPD is USD published in billions (scale 9) while NGDP_RPCH is PT at scale 0 — so interpret each series ' +
          'against its own entry.',
      ),
    series_count: z
      .number()
      .optional()
      .describe(
        'How many distinct series the result holds, present only on a staged result whose series_metadata lists the first 20 of more. SELECT DISTINCT series_key, unit, scale, decimals, series_reference_period FROM <table_name> ORDER BY series_key returns the attributes of every one.',
      ),
    unresolved_attributes: z
      .object({
        concepts: z
          .array(
            z.enum([
              'unit',
              'scale',
              'decimals',
              ...(Object.keys(WEO_GROUP_ATTRIBUTES) as (keyof typeof WEO_GROUP_ATTRIBUTES)[]),
            ]),
          )
          .describe('Attributes the recovery request failed to bring back, e.g. ["unit"].'),
        series_count: z
          .number()
          .describe('Series in the result whose value for a listed attribute is null.'),
        guidance: z
          .string()
          .describe(
            'How to get them: retry, or query the key with a * it names (or a * at one position), which matches every code there, so keep only the series requested.',
          ),
      })
      .optional()
      .describe(
        'Present only when a + key on the dimension an attribute is grouped by left coded or WEO series attributes unresolved, ' +
          'and the extra request that recovers them failed. A listed attribute that is null is then unknown, not unpublished. ' +
          'Absent when that request found no value — the dataflow publishes none — or was not needed.',
      ),
    missing_series: z
      .array(
        z
          .object({
            series_key: z
              .string()
              .describe(
                'A requested series that returned no observation: one code per key position, * where the key has *, e.g. ASM.NGDP_RPCH.A.',
              ),
            reason: z
              .enum(['no_data', 'no_data_in_range'])
              .describe(
                'What a query for this series alone reports: no_data when it has no observations at all, ' +
                  'no_data_in_range when it has some, but none inside start_period/end_period.',
              ),
            available_range: z
              .object({
                first: z.string().describe('Earliest time_period the series has.'),
                last: z.string().describe('Latest time_period the series has.'),
              })
              .optional()
              .describe('With no_data_in_range: the window the series covers.'),
          })
          .describe('One requested series the result does not carry.'),
      )
      .optional()
      .describe(
        'Requested series of a + key that returned no observation while others did, in key order: the page missing_series_limit and missing_series_offset select. ' +
          'A requested series is each combination of the codes listed at every position. ' +
          'Counted over the full result, so a series left out of a truncated preview is not listed. ' +
          'Empty when missing_series_offset is past the last one. Absent when every requested series returned.',
      ),
    missing_series_count: z
      .number()
      .optional()
      .describe(
        'How many requested series returned no observation in all, whichever page of them missing_series holds. Present with missing_series.',
      ),
    missing_series_next_offset: z
      .number()
      .optional()
      .describe(
        'The missing_series_offset of the next page. Present only while missing series remain after this one.',
      ),
    observation_count: z
      .number()
      .describe('Total observations in the result, after any last_n_observations selection.'),
    staged: z
      .boolean()
      .describe(
        'True when the complete observation set is stored on DataCanvas. canvas_id and table_name are present whenever true.',
      ),
    truncated: z
      .boolean()
      .describe(
        'True when the staged preview omits observations. Inline results always return the full selection.',
      ),
    canvas_id: z
      .string()
      .optional()
      .describe(
        'DataCanvas session ID — present when staged=true. Pass first to imf_dataframe_describe, then to imf_dataframe_query.',
      ),
    table_name: z
      .string()
      .optional()
      .describe(
        'DuckDB table name on the canvas — present when staged=true; reference in SQL via FROM <table_name>.',
      ),
    codes_table_name: z
      .string()
      .optional()
      .describe(
        'The staged lookup table holding dimension, code and name for every series in table_name.',
      ),
    retrieval_guidance: z
      .string()
      .optional()
      .describe(
        'Present when staged. Names the dataframe tools, label lookup join, and how to retrieve the full series attributes when the preview omits series.',
      ),
    source: z
      .string()
      .describe(
        'Attribution string required by IMF data terms: "Source: International Monetary Fund, <dataflow name>, <link>".',
      ),
  }),

  errors: [
    {
      reason: 'dataflow_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'dataflow_id matches no catalog dataflow on api.imf.org, or none under the agency_id and version given',
      severity: 'warning',
      recovery:
        'Call imf_list_databases to browse available dataflow IDs, or omit agency_id and version to auto-detect them.',
    },
    {
      reason: 'no_data',
      code: JsonRpcErrorCode.NotFound,
      when: 'Key is structurally valid but the dataflow holds no series for this code combination, or the dataflow publishes no series at all',
      /**
       * A coverage miss is this tool's ordinary negative answer, not an
       * incident — the response carries availability the caller acts on. Logging
       * it at `error` beside upstream faults is what makes the error stream
       * unreadable at the level alerting works on.
       */
      severity: 'notice',
      recovery:
        'Read the availability context in the error. An empty dataflow means no key will return data — call imf_list_databases and pick another dataflow. Otherwise, series_count 0 means the code itself has no coverage and dataflow_availability names codes that do, while series_count above 0 means the combination is wrong and available_codes names the codes that have data, stating how many of a dimension it shows when the list is capped.',
    },
    {
      reason: 'no_data_in_range',
      code: JsonRpcErrorCode.NotFound,
      when: 'The key returned observations but start_period/end_period excluded every one of them',
      severity: 'notice',
      recovery:
        'The key is valid — widen start_period/end_period to overlap the period range reported in the error, or omit both to get the full series.',
    },
    {
      reason: 'key_dimension_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: "Number of dot-separated segments in key does not match the dataflow's DSD dimension count",
      severity: 'warning',
      recovery:
        'Call imf_get_database to get the correct key_format for this dataflow, then reconstruct the key.',
    },
    {
      reason: 'empty_key_segment',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A dot-separated position in key is empty or blank, or holds only empty + members (USA.NGDP_RPCH.+), which matches no series upstream',
      severity: 'warning',
      recovery:
        'Put * at that position to match every code there, or a code from imf_get_database to pin it.',
    },
    {
      reason: 'wildcard_in_code_list',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A key position combines * with other codes in a + list, where the portal ignores the * and returns only the listed codes',
      severity: 'warning',
      recovery:
        'Use * alone at that position to match every code there, or list the wanted codes joined with +.',
    },
    {
      reason: 'invalid_key_code',
      code: JsonRpcErrorCode.ValidationError,
      when: "A key code is not in its dimension's codelist, checked before any data request",
      severity: 'warning',
      recovery:
        "Replace each named code with one from its dimension's codelist — a suggested code, or one found with imf_get_database using dimension_id and codelist_filter.",
    },
    {
      reason: 'key_too_long',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The IMF portal refused the data request because its URL is too long — a + list of a few hundred codes at one position',
      severity: 'warning',
      recovery:
        'Put * at the position the message names to match every code there, or split its codes across several calls.',
    },
    {
      reason: 'invalid_period_format',
      code: JsonRpcErrorCode.ValidationError,
      when: 'start_period or end_period is not one of the recognized period formats',
      severity: 'warning',
      recovery:
        'Use YYYY (annual), YYYY-SN (semi-annual), YYYY-QN (quarterly, e.g. 2023-Q1), YYYY-MM (monthly), or a calendar-valid YYYY-MM-DD (daily).',
    },
    {
      reason: 'invalid_period_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'start_period is later than end_period',
      severity: 'warning',
      recovery: 'Provide start_period less than or equal to end_period (chronological order).',
    },
    {
      reason: 'structure_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The dataflow structure (DSD) cannot be fetched after the dataflow catalog resolved successfully',
      retryable: true,
      recovery: 'Retry the structure lookup after a short wait.',
    },
    {
      reason: 'canvas_unavailable',
      code: JsonRpcErrorCode.ConfigurationError,
      when: 'output_mode="canvas" was requested but DataCanvas is disabled',
      recovery:
        'Enable DataCanvas with CANVAS_PROVIDER_TYPE=duckdb, or omit output_mode/use output_mode="auto" for an inline result.',
    },
    {
      /**
       * Re-raised from canvas acquisition: the framework's own hint says to
       * re-run the tool that produced the id, which is this one, and resending
       * the id fails again. canvas_id is an optional destination here, so
       * omitting it is the way back.
       */
      reason: 'canvas_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'canvas_id names a canvas that has expired, was lost on a server restart, or belongs to another session, and the result was to be staged on it (it spilled, or output_mode="canvas")',
      severity: 'warning',
      recovery:
        'Omit canvas_id to stage the result on a fresh canvas. The tables staged on the expired canvas went with it, so stage again each one you still need.',
    },
    {
      /**
       * Reached only when minting, with canvas_id omitted, and raised only for
       * output_mode="canvas", where the caller asked to stage. An auto-mode
       * call never asked, already holds the data, and returns it inline.
       */
      reason: 'canvas_capacity_exhausted',
      code: JsonRpcErrorCode.RateLimited,
      when: 'output_mode="canvas" was requested without canvas_id while DataCanvas holds as many canvases as it allows; an auto-mode call there returns the result inline instead',
      retryable: true,
      severity: 'warning',
      recovery:
        'Pass a canvas_id you already hold to stage the result on it, or use output_mode="auto" to receive the complete result inline.',
    },
    {
      reason: 'dataflow_list_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The dataflow catalog that dataflow_id is resolved against could not be fetched — fires before the DSD and data lookups are attempted',
      retryable: true,
      // Raised inside ImfSdmxService.fetchDataflows() and re-thrown untouched.
      thrownBy: 'service',
      recovery:
        'Retry in a few moments; the IMF SDMX 3.0 portal is intermittently unavailable and the catalog is cached for an hour once it succeeds.',
    },
    {
      reason: 'data_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The data request failed after its retries — the portal answered 5xx or an unusable body, could not be reached, or timed out — or the call spent its 45-second budget for upstream requests',
      retryable: true,
      // Raised inside ImfSdmxService.fetchData() and re-thrown untouched.
      thrownBy: 'service',
      recovery:
        'Retry shortly; the IMF portal is intermittently slow or unavailable. A wide key (* or a long + list) on a large dataflow can also be narrowed to fewer series so the portal answers sooner.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The IMF portal answered the data request with HTTP 429 after its retries',
      retryable: true,
      // Raised inside ImfSdmxService.fetchData() and re-thrown untouched.
      thrownBy: 'service',
      recovery:
        'Wait the retryAfter seconds the error carries, or a few seconds when it carries none, then retry the same call.',
    },
  ],

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Populated when empty or duplicate + members were dropped from key (naming each position and the key queried), ' +
          'when the portal refused the request for the release metadata, ' +
          'when a period bound was set but some observations carry a time_period label the range filter does not recognize, ' +
          'or when missing_series_offset is past the last missing series; ' +
          'every text that applies appears. Composes with retrieval_guidance, staged or not, when both apply.',
      ),
    missing_series_requested_limit: z
      .number()
      .optional()
      .describe(
        `The missing_series_limit requested, echoed only when it exceeded the per-call maximum of ${MISSING_SERIES_CAP_TEXT} and missing_series is present.`,
      ),
    missing_series_applied_limit: z
      .number()
      .optional()
      .describe(
        `The limit applied to missing_series instead — the per-call maximum of ${MISSING_SERIES_CAP_TEXT} — echoed beside missing_series_requested_limit.`,
      ),
  },

  async handler(input, ctx) {
    /**
     * Reject malformed or reversed period bounds before any upstream call.
     * periodSpan() returns null for unrecognized input; the per-observation
     * filter treats null as "don't filter", but as INPUT a null bound must be
     * fatal. Period filtering is client-side (IMF ignores startPeriod/endPeriod),
     * so rejecting known-bad input early is free and skips a wasted round-trip.
     */
    const startSpan = input.start_period ? periodSpan(input.start_period) : null;
    const endSpan = input.end_period ? periodSpan(input.end_period) : null;

    if (input.start_period && startSpan === null) {
      throw ctx.fail(
        'invalid_period_format',
        `start_period '${input.start_period}' is not a recognized period format (expected YYYY, YYYY-SN, YYYY-QN, YYYY-MM, or YYYY-MM-DD)`,
        { field: 'start_period', value: input.start_period },
      );
    }
    if (input.end_period && endSpan === null) {
      throw ctx.fail(
        'invalid_period_format',
        `end_period '${input.end_period}' is not a recognized period format (expected YYYY, YYYY-SN, YYYY-QN, YYYY-MM, or YYYY-MM-DD)`,
        { field: 'end_period', value: input.end_period },
      );
    }
    // Reversed only when the whole start period sits after the whole end period,
    // so a mixed-granularity forward range (2023-Q2 → 2023) is not misread as one.
    if (startSpan && endSpan && startSpan.lo > endSpan.hi) {
      throw ctx.fail(
        'invalid_period_range',
        `start_period '${input.start_period}' is after end_period '${input.end_period}' — start_period must be <= end_period`,
        { start_period: input.start_period, end_period: input.end_period },
      );
    }

    const svc = getImfSdmxService();

    // Resolve dataflow
    const dataflow = await svc.findDataflow(input.dataflow_id, input.agency_id, input.version, ctx);
    if (!dataflow) {
      const miss = await svc.describeDataflowMiss(
        input.dataflow_id,
        input.agency_id,
        input.version,
        ctx,
      );
      throw ctx.fail('dataflow_not_found', miss.message, {
        dataflowId: input.dataflow_id,
        ...(miss.hint ? { recovery: { hint: miss.hint } } : {}),
      });
    }

    // The catalog spelling — findDataflow resolves dataflow_id, agency_id, and
    // version case-insensitively, and the portal only answers the exact strings.
    const dataflowId = dataflow.id;

    // Get DSD to validate key dimension count
    let structure: Awaited<ReturnType<typeof svc.fetchDataflowStructure>>;
    try {
      structure = await svc.fetchDataflowStructure(
        dataflowId,
        dataflow.agencyId,
        dataflow.version,
        ctx,
      );
    } catch (err: unknown) {
      if (ctx.signal.aborted) throw err;
      if (err instanceof McpError && err.data?.reason === 'dataflow_list_unavailable') throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('not found')) {
        throw ctx.fail('dataflow_not_found', msg);
      }
      throw ctx.fail('structure_unavailable', msg);
    }

    /**
     * The portal matches codes case- and whitespace-sensitively, answering a
     * padded or lowercased code with HTTP 200 and zero series. Trim every
     * position and + member here; the codelist check below restores each code's
     * canonical spelling. Empty and repeated + members are dropped in the same
     * step: the portal ignores an empty member but counts a repeated one toward
     * its URL-length limit, and a position whose members were all blank is left
     * empty so it fails as one. Every check below sees the key that is sent.
     */
    const originalSegments = input.key.split('.');
    const expectedDims = structure.dimensions.length;
    const whole =
      originalSegments.length !== expectedDims
        ? foldWholeKeys(input.key, structure.dimensions)
        : undefined;
    if (whole && whole.kind !== 'exact') {
      const detail =
        whole.kind === 'broader'
          ? `combining their positions would select ${whole.additional} additional combinations`
          : 'a wildcard shares a position with a literal code across the keys';
      throw ctx.fail(
        'key_dimension_mismatch',
        `The input joins whole series keys with +; ${detail}.`,
        {
          keySegments: originalSegments.length,
          expectedDimensions: expectedDims,
          keyFormat: structure.keyFormat,
          recovery: {
            hint: 'Send the whole series keys in separate calls, or group only keys that form an exact grid.',
          },
        },
      );
    }
    const sentMembers = (whole?.key ?? input.key)
      .split('.')
      .map((segment) => segment.split('+').map((member) => member.trim()));
    const keySegments = sentMembers.map((members) =>
      [...new Set(members.filter((member) => member !== ''))].join('+'),
    );
    const trimmedKey = keySegments.join('.');
    const namePositions = (indexes: number[]) =>
      indexes
        .map((index) => `${index + 1} (${structure.dimensions[index]?.id ?? 'unknown'})`)
        .join(', ');

    // Validate key dimension count
    if (expectedDims > 0 && keySegments.length !== expectedDims) {
      throw ctx.fail(
        'key_dimension_mismatch',
        `Key has ${keySegments.length} segment(s) but dataflow '${dataflowId}' has ${expectedDims} dimension(s) (${structure.keyFormat})`,
        {
          keySegments: keySegments.length,
          expectedDimensions: expectedDims,
          keyFormat: structure.keyFormat,
        },
      );
    }

    /**
     * Reject blank positions before the data fetch. An empty segment is not a
     * wildcard upstream — it matches zero series and returns HTTP 200, which
     * would surface as a `no_data` blaming the codes. Rejecting names the `*`
     * that does wildcard the position, and keeps a template-substitution slip
     * from silently widening a one-series query to the whole dimension.
     */
    const blankPositions = keySegments.flatMap((segment, index) => (segment === '' ? [index] : []));
    if (blankPositions.length > 0) {
      const blankList = blankPositions.some((index) => (sentMembers[index]?.length ?? 0) > 1)
        ? ' A + list whose members are all blank is empty too.'
        : '';
      /**
       * The key and * are what the caller sends back, so content[] renders them
       * as code spans rather than escaping them to \*. The key format names
       * dimensions, never a value the caller sends, and stays escaped text.
       */
      throw ctx.fail(
        'empty_key_segment',
        `Key '${trimmedKey}' leaves position ${namePositions(blankPositions)} empty.${blankList} An empty position matches no series — use * to match every code there. Key format: ${structure.keyFormat}`,
        {
          key: trimmedKey,
          emptyPositions: blankPositions.map((index) => index + 1),
          keyFormat: structure.keyFormat,
        },
        { literals: [trimmedKey, '*'] },
      );
    }

    /**
     * `*` inside a + list is not a wildcard upstream: the portal drops it and
     * answers for the listed codes alone (USA+* returns USA only), a silent
     * subset of what the caller asked for.
     */
    const wildcardPositions = keySegments.flatMap((segment, index) => {
      const members = segment.split('+');
      return members.length > 1 && members.includes('*') ? [index] : [];
    });
    if (wildcardPositions.length > 0) {
      throw ctx.fail(
        'wildcard_in_code_list',
        `Key '${trimmedKey}' combines * with other codes at position ${namePositions(wildcardPositions)}. The portal ignores * inside a + list and returns only the listed codes — use * alone to match every code there, or list the codes. Key format: ${structure.keyFormat}`,
        {
          key: trimmedKey,
          positions: wildcardPositions.map((index) => index + 1),
          keyFormat: structure.keyFormat,
        },
        { literals: [trimmedKey, '*'] },
      );
    }

    /**
     * Resolve every code against its own dimension's codelist before the fetch.
     * An unknown code otherwise comes back as HTTP 200 with zero series and is
     * misdiagnosed as missing coverage. `*` and positions whose codelist resolved
     * empty pass through unchecked. Two spellings of one code resolve to one
     * member, so the repeat is dropped here, as an exact one was above.
     */
    const invalidCodes: InvalidKeyCode[] = [];
    const keyMembers = keySegments.map((segment, index) => {
      const dimension = structure.dimensions[index];
      const members = segment.split('+');
      if (!dimension || dimension.codelist.length === 0) return members;
      const resolved = members.map((member) => {
        if (member === '*') return member;
        const canonical = resolveCode(member, dimension.codelist);
        if (canonical) return canonical;
        const belongsTo = structure.dimensions.find(
          (other) => other !== dimension && resolveCode(member, other.codelist),
        )?.id;
        invalidCodes.push({
          position: index + 1,
          dimension: dimension.id,
          code: member,
          suggestions: nearestCodes(member, dimension.codelist),
          ...(belongsTo ? { belongsTo } : {}),
        });
        return member;
      });
      return [...new Set(resolved)];
    });
    if (invalidCodes.length > 0) {
      throw ctx.fail(
        'invalid_key_code',
        `Key '${trimmedKey}' uses ${invalidCodes.length} code(s) not in the codelist for their position: ${invalidCodes.map(describeInvalidCode).join('; ')}. Key format: ${structure.keyFormat}`,
        { key: trimmedKey, invalidCodes, keyFormat: structure.keyFormat },
        {
          literals: [
            trimmedKey,
            ...invalidCodes.flatMap(({ code, suggestions }) => [code, ...suggestions]),
          ],
        },
      );
    }
    /**
     * The normalized key: trimmed, in codelist spelling, with no empty or
     * repeated member. It drives the data request, both availability probes,
     * every message, and the `key` echo; `keyMembers` holds its codes per position.
     */
    const key = keyMembers.map((members) => members.join('+')).join('.');

    /**
     * Every notice the response carries, composed into the one `notice` slot in
     * the order they arise. All but the one `missing_series_offset` draws count
     * toward automatic placement.
     */
    const notices: string[] = [];
    if (whole)
      notices.push(`Queried as ${key}, which selects the same series as the joined whole keys.`);
    const droppedNotice = describeDroppedMembers(
      sentMembers,
      keyMembers,
      structure.dimensions,
      key,
    );
    if (droppedNotice) notices.push(droppedNotice);

    /**
     * The portal refuses a request URL past its length limit without saying
     * which part is long; the position listing the most characters is the one
     * a `*` or a split shortens most.
     */
    const keyTooLong = () => {
      const lengths = keyMembers.map((members) => encodeURIComponent(members.join('+')).length);
      const index = lengths.indexOf(Math.max(...lengths));
      const memberCount = keyMembers[index]?.length ?? 0;
      return ctx.fail(
        'key_too_long',
        `Key is too long for one IMF data request — the portal refused the request URL for its length. Its longest part is position ${namePositions([index])}, which lists ${memberCount} code${memberCount === 1 ? '' : 's'}.`,
        {
          position: index + 1,
          dimension: structure.dimensions[index]?.id,
          memberCount,
          keyLength: key.length,
        },
      );
    };

    // Fetch data
    // Preserve the service's actual McpError code, reason, retryability, and
    // cause. A data-request failure is not evidence that the DSD was unavailable.
    const includeNotes = input.include_methodology_notes === true;
    /** `attributes` is the structure whose release metadata to ask for, or undefined to ask for none. */
    const fetchObservations = (
      lastNObservations: number | undefined,
      attributes: typeof structure | undefined,
    ) =>
      svc
        .fetchData(
          dataflow.agencyId,
          dataflowId,
          dataflow.version,
          key,
          input.start_period,
          input.end_period,
          ctx,
          ctx.signal,
          lastNObservations,
          includeNotes,
          attributes,
        )
        .catch((err: unknown) => {
          if (err instanceof McpError && err.data?.reason === 'key_too_long') throw keyTooLong();
          throw err;
        });

    /**
     * The portal honors `lastNObservations` per series but ignores the period
     * bounds, so N is forwarded only when no bound is set; with one, the range
     * is applied locally and N selected inside it. The portal also counts null
     * padding toward N, so a series whose last N cells hold padding would lose
     * real rows in the drop below: when one came back with N cells and padding
     * among them, the request is fetched again in full and N selected locally.
     */
    const lastN = input.last_n_observations;
    const forwardedN = input.start_period || input.end_period ? undefined : lastN;
    let queryResult = await fetchObservations(forwardedN, structure);
    let { releaseMetadataRefused } = queryResult;
    if (forwardedN !== undefined && paddingHidesRows(queryResult.observations, forwardedN)) {
      ctx.log.debug('lastNObservations response carried null padding; re-fetching in full', {
        dataflowId,
        key,
        lastN: forwardedN,
      });
      // A list the portal has just refused is not sent to it again.
      queryResult = await fetchObservations(
        undefined,
        releaseMetadataRefused ? undefined : structure,
      );
      releaseMetadataRefused ??= queryResult.releaseMetadataRefused;
    }
    if (releaseMetadataRefused) notices.push(releaseMetadataRefusedNotice(includeNotes));
    const nonPaddingObservations = queryResult.observations.filter((obs) => !isNullPadding(obs));

    // Apply period filter server-side (startSpan / endSpan validated at handler top).
    const filteredObservations =
      startSpan || endSpan
        ? nonPaddingObservations.filter((obs) => periodInRange(obs.time_period, startSpan, endSpan))
        : nonPaddingObservations;

    /**
     * The requested range emptied a response that did carry data. That is a
     * range problem, not a coverage one, so it gets its own reason and skips the
     * availability probe — listing the codes that do have data would name the
     * very codes the caller used and point the recovery at the wrong input.
     */
    if (filteredObservations.length === 0 && nonPaddingObservations.length > 0) {
      const { first, last } = observedRange(nonPaddingObservations);
      const requested = periodLabel(input.start_period, input.end_period);
      const message =
        `Key '${key}' in '${dataflowId}' has data, but none within the requested range (${requested}). ` +
        `${nonPaddingObservations.length} observation(s) were returned, spanning ${first} – ${last}.`;

      throw ctx.fail('no_data_in_range', message, {
        key,
        dataflowId,
        requested_range: {
          ...(input.start_period ? { start_period: input.start_period } : {}),
          ...(input.end_period ? { end_period: input.end_period } : {}),
        },
        available_range: { first, last },
        excluded_observation_count: nonPaddingObservations.length,
        // The contract's static hint cannot name the window, so this throw-site
        // hint overrides it — the observed range is the whole point here.
        recovery: {
          hint: `The key is valid — data spans ${first} – ${last}. Set start_period/end_period to overlap that window, or omit both for the full series.`,
        },
      });
    }

    // Upstream returned nothing for this key — a coverage question, so enrich
    // with availability to separate "code not covered" from "wrong combination".
    if (filteredObservations.length === 0) {
      // Uses the first dimension code from the key (e.g. "TUR" from "TUR.MFS135.M").
      // A failed lookup comes back null; only a caller cancellation throws.
      const firstCode = key.split('.')[0] ?? '';
      const availability = await svc.fetchAvailabilityConstraint(
        dataflow,
        firstCode,
        ctx,
        ctx.signal,
      );

      /**
       * A key-scoped constraint answers "does this code have series" and nothing
       * more: an uncovered code in a populated dataflow and a dataflow that
       * publishes nothing at all both come back as `series_count: 0` with an
       * empty cube region, byte-identical apart from the ids. Only the
       * dataflow-wide constraint separates them — so ask for it, and only on the
       * path that already has no data to return.
       */
      const dataflowAvailability =
        availability?.series_count === 0
          ? await svc.fetchAvailabilityConstraint(dataflow, '', ctx, ctx.signal)
          : null;

      let noDataMsg: string;
      let recoveryHint: string | undefined;

      if (
        availability &&
        availability.series_count === 0 &&
        dataflowAvailability?.series_count === 0
      ) {
        // The dataflow itself is empty. Every key returns this, so pointing the
        // caller at a different code is a loop with no exit.
        noDataMsg =
          `Dataflow '${dataflowId}' publishes no series at all — it is empty, so every key ` +
          `returns no data, including this one. Recently added vintage dataflows are commonly empty ` +
          `until the IMF populates them.`;
        recoveryHint =
          `'${dataflowId}' holds no data — changing the key will not help. ` +
          `Call imf_list_databases to pick a different dataflow.`;
      } else if (availability && availability.series_count === 0) {
        // The code is uncovered inside a dataflow that does publish series. When
        // the dataflow-wide constraint came back, it names codes that do have
        // data — the correction the old "try a different code" hint never gave.
        const coverage = dataflowAvailability
          ? describeCoverage(dataflowAvailability.available_codes)
          : '';
        const coverageLine = coverage ? ` Codes with data in this dataflow: ${coverage}.` : '';
        const totalLine = dataflowAvailability
          ? ` The dataflow itself publishes ${dataflowAvailability.series_count} series.`
          : '';
        noDataMsg =
          `'${firstCode}' has 0 series in '${dataflowId}' — ` +
          `this code has no coverage in this dataflow.${totalLine} ` +
          `Coverage is narrower than the codelist; check availability rather than the codelist to pick codes.${coverageLine}`;
        recoveryHint =
          `'${firstCode}' is not covered in '${dataflowId}'. ` +
          `Try a different code — the codelist may include codes with no actual data.${coverageLine}`;
      } else if (availability) {
        // A capped dimension states how many of how many it is showing —
        // an unannotated slice reads as the full set (see AvailabilityDimension).
        const dimLines = describeCoverage(availability.available_codes);
        const timeLine =
          availability.time_period_start || availability.time_period_end
            ? ` Available time range: ${availability.time_period_start ?? '?'} – ${availability.time_period_end ?? '?'}.`
            : '';
        noDataMsg =
          `No data for key '${key}' in '${dataflowId}' ` +
          `(${availability.series_count} series exist for '${firstCode}', but this combination has none). ` +
          `Available codes per dimension: ${dimLines}.${timeLine}`;
        recoveryHint =
          `The combination is wrong — '${firstCode}' has ${availability.series_count} series but not for this key. ` +
          `Available codes: ${dimLines}.${timeLine}`;
      } else {
        // The static recovery reads availability context, which this error has none of.
        noDataMsg = `No data returned for key '${key}' in dataflow '${dataflowId}'`;
        recoveryHint =
          `Coverage could not be checked: the IMF availability lookup did not return a usable answer, so whether the code or the combination has no data is unknown. ` +
          `Retry the query, or call imf_get_database for '${dataflowId}' with available_only=true to list the codes that have data.`;
      }

      throw ctx.fail('no_data', noDataMsg, {
        key,
        dataflowId,
        ...(availability ? { availability } : {}),
        ...(dataflowAvailability ? { dataflow_availability: dataflowAvailability } : {}),
        ...(recoveryHint ? { recovery: { hint: recoveryHint } } : {}),
      });
    }

    /**
     * Selected after the emptiness checks, so they see exactly the set they see
     * without N, and N ≥ 1 never empties a series that has observations.
     */
    const selectedObservations =
      lastN === undefined ? filteredObservations : lastNPerSeries(filteredObservations, lastN);

    /**
     * A label periodSpan() cannot read is returned rather than dropped — dropping
     * data over an unknown label shape is worse than ignoring the bound for it.
     * But leaving that silent is how a coarse bound quietly dropped a whole year
     * before, so say it: the response would otherwise echo a range it did not
     * apply to these rows.
     */
    if (startSpan || endSpan) {
      const unrecognized = selectedObservations.filter(
        (obs) => periodSpan(obs.time_period) === null,
      );
      if (unrecognized.length > 0) {
        const samples = [...new Set(unrecognized.map((obs) => obs.time_period))].slice(0, 3);
        notices.push(unparseablePeriodNotice(unrecognized.length, samples));
      }
    }
    /** The notice text automatic placement measures, before the missing-series page can add to it. */
    const measuredNotice = notices.join(' ');

    /**
     * Requested series the portal left out of a + key's response, named over
     * the full result before choosing its inline or staged placement.
     */
    const missingLimit = applyCountCap(
      input.missing_series_limit,
      MAX_MISSING_SERIES_LIMIT,
      'missing_series_limit',
      ctx,
    );
    const missing = findMissingSeries(keyMembers, filteredObservations, nonPaddingObservations, {
      limit: missingLimit,
      offset: input.missing_series_offset,
    });
    if (missing && missingLimit !== input.missing_series_limit) {
      ctx.enrich({
        missing_series_requested_limit: input.missing_series_limit,
        missing_series_applied_limit: missingLimit,
      });
    }
    if (missing?.listed.length === 0) {
      notices.push(
        `missing_series_offset ${input.missing_series_offset} is past the end of the ${missing.count} requested series with no observations; request a smaller offset to list them.`,
      );
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    /**
     * Attributes belong to a series, not to a query. Everything downstream — the
     * inline payload, the canvas rows, the rendered text — reads them through
     * this lookup so a row can only ever receive its own series' unit and scale.
     * The flat fallback covers a series the upstream payload described no
     * attributes for.
     */
    const weo = isWeoDataflow(dataflow.agencyId, dataflowId);
    const seriesKeys = [...new Set(selectedObservations.map((obs) => obs.series_key))];
    const weoAttributesBySeries = new Map<string, SeriesAttributes>();
    const attributesFor = (seriesKey: string): SeriesAttributes => {
      const own = queryResult.seriesAttributesByKey[seriesKey];
      if (!weo) return own ?? queryResult.seriesAttributes;
      const known = weoAttributesBySeries.get(seriesKey);
      if (known) return known;
      const attributes = {
        ...(own ?? { unit: null, scale: null, decimals: null }),
        ...weoMetadata(own, includeNotes),
      };
      weoAttributesBySeries.set(seriesKey, attributes);
      return attributes;
    };

    // One series needs no per-series list — series_attributes already describes it.
    const seriesMetadata =
      seriesKeys.length > 1
        ? seriesKeys.map((seriesKey) => {
            const attrs = attributesFor(seriesKey);
            return {
              series_key: seriesKey,
              ...(weo ? weoMetadata(attrs, includeNotes) : {}),
              unit: attrs.unit,
              scale: attrs.scale,
              decimals: attrs.decimals,
              ...(attrs.reference_period != null
                ? { reference_period: attrs.reference_period }
                : {}),
            };
          })
        : undefined;

    /**
     * The flat field is pinned to the first series of the result rather than the
     * first the decoder happened to reach, so `series_attributes` and
     * `series_metadata[0]` always describe the same series. Observations are
     * ordered by the dates each period spans, not by series, so the two orders
     * are otherwise unrelated — and a flat record
     * that silently belongs to a different series than the list's head is the
     * same class of confusion the per-series list exists to end.
     */
    const primarySeriesKey = seriesKeys[0];
    const seriesAttributes = primarySeriesKey
      ? attributesFor(primarySeriesKey)
      : queryResult.seriesAttributes;

    /**
     * Attributes the recovery request failed to bring back, counted over the
     * series still null for one of them. A failure the decode has nothing left
     * null for is no failure the caller can see.
     */
    const unresolved = queryResult.unresolvedAttributes;
    const unresolvedSeriesCount = unresolved
      ? seriesKeys.filter((seriesKey) => {
          const attrs = attributesFor(seriesKey);
          return unresolved.concepts.some((concept) => attrs[concept] === null);
        }).length
      : 0;
    const unresolvedAttributes =
      unresolved && unresolvedSeriesCount > 0
        ? {
            concepts: unresolved.concepts,
            series_count: unresolvedSeriesCount,
            guidance: unresolvedGuidance(unresolved),
          }
        : undefined;

    ctx.log.info('Data query completed', {
      dataflowId,
      key,
      observations: selectedObservations.length,
      series: seriesKeys.length,
    });

    const source = `Source: International Monetary Fund, ${dataflow.name}, ${IMF_DATA_PORTAL}`;
    const base = {
      dataflow_id: dataflowId,
      key,
      ...(input.start_period ? { start_period: input.start_period } : {}),
      ...(input.end_period ? { end_period: input.end_period } : {}),
      ...(lastN !== undefined ? { last_n_observations: lastN } : {}),
      series_attributes: seriesAttributes,
      publication_date: queryResult.publicationDate,
      update_date: queryResult.updateDate,
      ...(includeNotes
        ? { dataset_methodology_notes: queryResult.datasetMethodologyNotes ?? null }
        : {}),
      ...(seriesMetadata ? { series_metadata: seriesMetadata } : {}),
      ...(unresolvedAttributes ? { unresolved_attributes: unresolvedAttributes } : {}),
      ...(missing
        ? {
            missing_series: missing.listed,
            missing_series_count: missing.count,
            ...(missing.nextOffset !== undefined
              ? { missing_series_next_offset: missing.nextOffset }
              : {}),
          }
        : {}),
      observation_count: selectedObservations.length,
      source,
    };

    const codeLabels = seriesCodeLabels(seriesKeys, structure.dimensions);
    const inlineResult = {
      ...base,
      code_labels: codeLabels,
      observations: selectedObservations,
      staged: false,
      truncated: false,
    } satisfies QueryDatasetResult;

    // Canvas stage/spill path
    const canvas = getCanvas();
    const explicit = input.output_mode === 'canvas';
    if (explicit && !canvas) {
      throw ctx.fail(
        'canvas_unavailable',
        'output_mode="canvas" requires DataCanvas, but no canvas provider is configured',
      );
    }
    if (
      !canvas ||
      (!explicit &&
        serializedResultChars(inlineResult, measuredNotice) <= AUTO_STAGE_THRESHOLD_CHARS)
    ) {
      return inlineResult;
    }

    /**
     * A staged result carries a preview bounded by count (STAGED_PREVIEW_SERIES).
     * Acquisition refuses it two ways a caller can act on: a canvas_id that is
     * gone, re-raised with this tool's recovery, and the canvas cap on a mint.
     * Anything else, and any failure once the caller has cancelled, propagates
     * untouched.
     */
    let instance: Awaited<ReturnType<typeof canvas.acquire>>;
    try {
      instance = await canvas.acquire(input.canvas_id, ctx);
    } catch (err: unknown) {
      if (ctx.signal.aborted || !(err instanceof McpError)) throw err;
      const reason = err.data?.reason;
      if (reason === 'canvas_not_found') {
        throw ctx.fail(
          'canvas_not_found',
          `Canvas '${input.canvas_id}' is not found or has expired, so the result could not be staged on it.`,
          { canvasId: input.canvas_id },
          { cause: err },
        );
      }
      if (reason !== 'canvas_capacity_exhausted') throw err;
      if (explicit) {
        throw ctx.fail(
          'canvas_capacity_exhausted',
          'DataCanvas is at its canvas cap, so output_mode="canvas" could not stage the result on a fresh canvas.',
          undefined,
          { cause: err },
        );
      }
      /**
       * An auto-mode caller never asked to stage, the data is already fetched,
       * and under MCP_AUTH_MODE=none the occupied slots can be other callers',
       * so the result is served the way a canvas-off one is. Nothing else
       * records the cap once the refusal is answered here.
       */
      ctx.log.warning('DataCanvas is at its canvas cap; the complete result was returned inline', {
        dataflowId,
        key,
        cap: err.data?.cap,
        activeCount: err.data?.activeCount,
      });
      return inlineResult;
    }
    const tableName = `imf_${idGenerator.generateRandomString(8, TABLE_NAME_CHARS)}`;
    const listCut = seriesKeys.length > STAGED_PREVIEW_SERIES;
    const previewKeys = seriesKeys.slice(0, STAGED_PREVIEW_SERIES);
    const preview = stagedPreview(selectedObservations, new Set(previewKeys));
    const codesTableName = `${tableName}_codes`;
    const weoColumns = weo ? Object.keys(weoMetadata(undefined, includeNotes)) : [];
    const sqlAttributes = [
      'series_key',
      'unit',
      'scale',
      'decimals',
      'series_reference_period',
      ...(weo ? ['publication_date', ...weoColumns] : []),
    ].join(', ');
    const stageGuidance = `The complete result is staged on DataCanvas. Call imf_dataframe_describe with canvas_id first to inspect tables and columns, then call imf_dataframe_query with canvas_id and SQL against table_name. Join ${codesTableName} on dimension and code using split_part(series_key, '.', position), where position is the one-based dimension position in key_format.`;

    /**
     * Column types are declared, not sniffed. Left to the framework, a column is
     * typed from the first 100 rows, and rows stage earliest period first: a rate
     * pegged at 1 for its first 100 months typed `value` BIGINT and truncated every
     * later fraction, and a lead of null values kept for their status typed it
     * VARCHAR. One entry per field of the row mapping below, in the same order.
     * The dataset's note has none: it would repeat thousands of characters on every row.
     */
    const schema: ColumnSchema[] = [
      { name: 'dataflow_id', type: 'VARCHAR' },
      { name: 'series_key', type: 'VARCHAR' },
      { name: 'time_period', type: 'VARCHAR' },
      { name: 'value', type: 'DOUBLE' },
      { name: 'status', type: 'VARCHAR' },
      { name: 'unit', type: 'VARCHAR' },
      { name: 'scale', type: 'VARCHAR' },
      { name: 'decimals', type: 'INTEGER' },
      { name: 'series_reference_period', type: 'VARCHAR' },
      { name: 'reference_period', type: 'VARCHAR' },
      { name: 'publication_date', type: 'VARCHAR' },
      { name: 'update_date', type: 'VARCHAR' },
      ...weoColumns.map((name) => ({ name, type: 'VARCHAR' as const })),
    ];
    const rows = selectedObservations.map((obs) => {
      const attrs = attributesFor(obs.series_key);
      return {
        dataflow_id: dataflowId,
        series_key: obs.series_key,
        time_period: obs.time_period,
        value: obs.value,
        status: obs.status,
        unit: attrs.unit,
        scale: attrs.scale,
        decimals: attrs.decimals,
        series_reference_period: attrs.reference_period ?? null,
        reference_period: obs.reference_period ?? null,
        publication_date: queryResult.publicationDate,
        update_date: queryResult.updateDate,
        ...(weo ? weoMetadata(attrs, includeNotes) : {}),
      };
    });
    const labelSchema: ColumnSchema[] = [
      { name: 'dimension', type: 'VARCHAR' },
      { name: 'code', type: 'VARCHAR' },
      { name: 'name', type: 'VARCHAR' },
    ];
    const registered: string[] = [];
    try {
      await instance.registerTable(tableName, rows, { schema, signal: ctx.signal });
      registered.push(tableName);
      await instance.registerTable(codesTableName, codeLabels, {
        schema: labelSchema,
        signal: ctx.signal,
      });
      registered.push(codesTableName);
      ctx.signal.throwIfAborted();
    } catch (err) {
      // The provider rolls back a failed registration; reclaim each committed table.
      const cleanup = await Promise.allSettled(registered.map((name) => instance.drop(name)));
      if (cleanup.some((result) => result.status === 'rejected')) {
        ctx.log.warning('Could not remove every table after failed IMF staging', { tableName });
      }
      throw err;
    }

    return {
      ...base,
      ...(seriesMetadata
        ? { series_metadata: seriesMetadata.slice(0, STAGED_PREVIEW_SERIES) }
        : {}),
      ...(listCut ? { series_count: seriesKeys.length } : {}),
      observations: preview,
      code_labels: listCut ? seriesCodeLabels(previewKeys, structure.dimensions) : codeLabels,
      staged: true,
      truncated: preview.length < selectedObservations.length,
      canvas_id: instance.canvasId,
      table_name: tableName,
      codes_table_name: codesTableName,
      retrieval_guidance: listCut
        ? `${stageGuidance} series_metadata lists the first ${STAGED_PREVIEW_SERIES} of ${seriesKeys.length} series, and observations stops before the first row of any other; SELECT DISTINCT ${sqlAttributes} FROM ${tableName} ORDER BY series_key returns the attributes of all ${seriesKeys.length}.`
        : weo
          ? `${stageGuidance} SELECT DISTINCT ${sqlAttributes} FROM ${tableName} ORDER BY series_key returns the metadata for each series.`
          : stageGuidance,
    } satisfies QueryDatasetResult;
  },

  format: formatQueryDataset,
});
