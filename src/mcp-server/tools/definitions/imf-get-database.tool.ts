/**
 * @fileoverview Tool: imf_get_database — fetch a dataflow's dimension list with a
 * labelled, capped codelist preview per dimension or opt-in pages of codes with
 * published data, and a notice separating a codelist_filter that matched nothing
 * from a codelist that could not be resolved.
 * @module mcp-server/tools/definitions/imf-get-database.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { areLimitsClamped } from '@/config/server-config.js';
import {
  CODELIST_PREVIEW_LIMIT,
  MAX_CODELIST_PAGE_LIMIT,
  projectCodelist,
  projectCodeRows,
} from '@/mcp-server/codelist-page.js';
import { applyCountCap, countInput } from '@/mcp-server/count-limit.js';
import { validateDatasetKey } from '@/mcp-server/dataset-key.js';
import { formatHierarchy, hierarchyPage, hierarchyReference } from '@/mcp-server/hierarchy-page.js';
import {
  blankAsUnset,
  blankAsUnsetBoolean,
  blankAsUnsetNumber,
} from '@/mcp-server/optional-input.js';
import { hierarchySelector } from '@/services/imf-sdmx/imf-hierarchy.js';
import { getImfSdmxService } from '@/services/imf-sdmx/imf-sdmx-service.js';

/** IMF SDMX 3.0 data portal base URL — used to construct per-dataflow attribution links. */
const IMF_DATA_PORTAL = 'https://data.imf.org/';
const HIERARCHY_ENRICHMENT_BUDGET_MS = 5_000;

/** The page cap as descriptions print it. */
const PAGE_CAP = MAX_CODELIST_PAGE_LIMIT.toLocaleString('en-US');

export const imfGetDatabase = tool('imf_get_database', {
  description:
    "Fetch a dataflow's dimension list with a codelist preview for each dimension. " +
    'Resolves human-readable terms to SDMX codes (e.g. "United States" → USA, ' +
    '"Constant prices" → NGDP_RPCH). ' +
    'Required before imf_query_dataset — SDMX keys are opaque without codelist lookups. ' +
    `Each codelist is capped at the first ${CODELIST_PREVIEW_LIMIT} entries by default, including previews filtered by codelist_filter. ` +
    'Set dimension_id to retrieve one codelist with bounded limit/offset paging after the optional codelist_filter, which keeps codes whose ID or name contains every word given. ' +
    'A selected dimension advertises any IMF hierarchies that reference its codelist. Pass hierarchy_id to page a tree by node occurrence, including links to its parents. ' +
    'Set available_only=true to page codes the dataflow actually publishes, with series and time coverage metadata; availability filtering happens before codelist_filter and paging. ' +
    'Supply a key to restrict availability to matching series. A code listed for each dimension does not guarantee that their combination exists. ' +
    'The imf://database/{dataflow_id} resource provides the same bounded discovery summary. ' +
    "Economy codes depend on the dimension, and its codelist decides: COUNTRY, COUNTERPART_COUNTRY and JURISDICTION take ISO 3-letter codes (USA, GBR, DEU — not US, GB, DE), while REF_AREA and COUNTERPART_AREA take 2-letter codes (NA_MAIN's REF_AREA lists AE, not ARE). " +
    'The key_format field shows the exact dimension order required by imf_query_dataset. ' +
    'Note: codelists enumerate the code universe, not actual coverage — valid codes can still ' +
    'return no_data if the combination has no series in this dataflow.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  input: z
    .object({
      dataflow_id: z
        .string()
        .describe('Dataflow identifier from imf_list_databases, e.g. WEO, BOP, CPI.'),
      agency_id: blankAsUnset(z.string().optional()).describe(
        'Agency ID that publishes this dataflow, e.g. IMF.RES or IMF.STA, matched case-insensitively. ' +
          'Auto-detected from the dataflow list when omitted.',
      ),
      version: blankAsUnset(z.string().optional()).describe(
        'Dataflow version, e.g. 9.0.0. Auto-detected from the dataflow list when omitted.',
      ),
      codelist_filter: blankAsUnset(z.string().trim().min(1).optional()).describe(
        "Optional words to search for in each dimension's codelist, split on spaces and commas. A code matches " +
          'when every word appears in its ID or name. Searches ignore case, accents, quote style and, in labels, dashes between letters. ' +
          `Filtering runs before the ${CODELIST_PREVIEW_LIMIT}-entry preview or selected-dimension page. ` +
          'Example: "CPI", "GDP constant prices", or "NGDP_RPCH percent" surfaces matching WEO indicator codes.',
      ),
      include_definitions: blankAsUnsetBoolean(z.boolean().default(false)).describe(
        'Include distinct English code descriptions on this dimension or hierarchy page. Requires dimension_id. Definitions are not searched. Default false.',
      ),
      available_only: blankAsUnsetBoolean(z.boolean().default(false)).describe(
        'Return only codes reported with published data. Defaults to false. Supplying key always enables availability.',
      ),
      key: blankAsUnset(z.string().optional()).describe(
        'Restrict coverage to matching series, e.g. EGY.*.*.*.Q in BOP. Use imf_query_dataset syntax in key_format order, * for every code at a position and + for alternatives. Joined whole keys must form an exact grid. Implies available_only=true. Omit for the full dataflow.',
      ),
      dimension_id: blankAsUnset(z.string().trim().min(1).optional()).describe(
        'Exact dimension ID from this tool, e.g. INDICATOR. Select one dimension to page beyond its preview.',
      ),
      hierarchy_id: blankAsUnset(z.string().trim().min(1).optional()).describe(
        'Hierarchy ID from the selected dimension, or agency:id(version) to select an exact version, e.g. IMF.RES:H_WEO_COUNTRIES(1.0.1). Requires dimension_id and cannot be combined with available_only or key.',
      ),
      limit: blankAsUnsetNumber(countInput(MAX_CODELIST_PAGE_LIMIT).optional()).describe(
        areLimitsClamped()
          ? `Entries to return from the selected dimension. Valid only with dimension_id; default ${CODELIST_PREVIEW_LIMIT}. One call returns at most ${PAGE_CAP}, so a larger limit returns ${PAGE_CAP} and echoes requested_limit and applied_limit. next_offset, present while matches remain, starts the next page.`
          : `Entries to return from the selected dimension, from 1 to ${PAGE_CAP}. Valid only with dimension_id; default ${CODELIST_PREVIEW_LIMIT}. next_offset, present while matches remain, starts the next page.`,
      ),
      offset: blankAsUnsetNumber(z.number().int().min(0).optional()).describe(
        'Matching entries to skip in the selected dimension before this page. Valid only with dimension_id; default 0.',
      ),
    })
    .superRefine((input, refinement) => {
      if (input.include_definitions && !input.dimension_id) {
        refinement.addIssue({
          code: 'custom',
          path: ['dimension_id'],
          message: 'dimension_id is required when include_definitions is true.',
        });
      }
      if (
        input.dimension_id === undefined &&
        (input.limit !== undefined || input.offset !== undefined)
      ) {
        refinement.addIssue({
          code: 'custom',
          path: ['dimension_id'],
          message: 'dimension_id is required when limit or offset is provided.',
        });
      }
      if (
        input.hierarchy_id !== undefined &&
        (input.dimension_id === undefined || input.available_only || input.key !== undefined)
      ) {
        refinement.addIssue({
          code: 'custom',
          path: ['hierarchy_id'],
          message:
            'hierarchy_id requires dimension_id and cannot be combined with available_only or key.',
        });
      }
    }),
  output: z.object({
    dataflow_id: z.string().describe('Dataflow identifier, e.g. WEO, BOP, CPI.'),
    agency_id: z.string().describe('Agency that publishes this dataflow, e.g. IMF.RES, IMF.STA.'),
    version: z.string().describe('Dataflow version string, e.g. 9.0.0.'),
    dsd_version: z
      .string()
      .optional()
      .describe(
        'Version of the underlying data structure definition (DSD) that backs this dataflow. ' +
          'Differs from version when the dataflow references a shared DSD (e.g. IIP → DSD_BOP at 24.0.0).',
      ),
    structure_ref: z
      .string()
      .optional()
      .describe(
        'Identifier of the underlying DSD, e.g. DSD_BOP. Several dataflows can share one DSD.',
      ),
    name: z.string().describe('Human-readable dataflow name.'),
    description: z
      .string()
      .optional()
      .describe(
        "This dataflow's own description in full — not the shared DSD's, and not the " +
          'shortened preview imf_list_databases returns for the same id. Absent when the ' +
          'dataflow publishes none.',
      ),
    codelist_filter: z
      .string()
      .optional()
      .describe(
        'Echo of the codelist_filter that produced this result. Absent when no filter was applied — ' +
          'an empty codelist then means the codelist could not be resolved, not that the filter missed.',
      ),
    available_only: z
      .literal(true)
      .optional()
      .describe(
        'True when dimensions contain published availability coverage rather than codelists.',
      ),
    key: z
      .string()
      .optional()
      .describe('Canonical key restricting availability, present when a key was supplied.'),
    series_count: z
      .number()
      .optional()
      .describe(
        'Series published in the requested scope before filtering or paging. Present when available_only is true.',
      ),
    time_period_start: z
      .string()
      .nullable()
      .optional()
      .describe(
        'First day with published data in any series, as YYYY-MM-DD, e.g. 1980-01-01. Null when the constraint omits it or names no calendar date.',
      ),
    time_period_end: z
      .string()
      .nullable()
      .optional()
      .describe(
        'Last day with published data in any series, inclusive, as YYYY-MM-DD, e.g. 2031-12-31 when the latest period is 2031. imf_query_dataset accepts it as start_period or end_period. Null when the constraint omits it or names no calendar date.',
      ),
    dimension_id: z
      .string()
      .optional()
      .describe('Selected dimension ID. Absent when previews for every dimension were returned.'),
    hierarchies: z
      .array(hierarchyReference)
      .nullable()
      .optional()
      .describe(
        'Hierarchy references for the selected codelist. Null when unavailable, empty when none reference the codelist, and omitted without dimension_id.',
      ),
    hierarchy: hierarchyPage
      .optional()
      .describe('Selected hierarchy page. Present when hierarchy_id is supplied.'),
    key_format: z
      .string()
      .describe(
        'Dimension names in dot-separated keyPosition order, e.g. COUNTRY.INDICATOR.FREQUENCY. ' +
          'Use this exact format when constructing the key for imf_query_dataset.',
      ),
    truncated: z
      .boolean()
      .describe('True when the returned codelist or hierarchy page omits matching rows.'),
    dimensions: z
      .array(
        z
          .object({
            id: z.string().describe('Dimension identifier used in the key, e.g. COUNTRY.'),
            name: z
              .string()
              .describe(
                'Human-readable dimension label from the DSD concept scheme, e.g. Weight Type for WGT_TYPE. ' +
                  'Falls back to the dimension id when the structure names no concept.',
              ),
            position: z.number().describe('Zero-based position in the key string.'),
            codelist: z
              .array(
                z
                  .object({
                    id: z.string().describe('Machine code for this dimension value, e.g. USA.'),
                    definition: z
                      .string()
                      .optional()
                      .describe('Distinct English code description, when requested and available.'),
                    name: z
                      .string()
                      .describe('Human-readable label for this value, e.g. United States.'),
                  })
                  .describe('A single codelist entry: machine code and human-readable name.'),
              )
              .describe(
                'Valid codelist codes for this dimension, or codes reported with published data when available_only is true. ' +
                  `Unselected previews show up to ${CODELIST_PREVIEW_LIMIT} entries after optional filtering. ` +
                  `Select dimension_id and use limit/offset for a bounded page of up to ${PAGE_CAP} entries. ` +
                  'Empty means the filter matched nothing when codelist_filter is echoed back, no coverage was reported in availability mode, ' +
                  'or the codelist could not be resolved in normal mode — see notice.',
              ),
            codelist_truncated: z
              .boolean()
              .describe('True when matching codes were omitted before or after this page.'),
            available_count: z
              .number()
              .optional()
              .describe(
                'Codes reported with published data before codelist_filter. Present when available_only is true.',
              ),
            unfiltered_count: z
              .number()
              .describe(
                'Source codes before codelist_filter: the complete resolved codelist normally, or published codes when available_only is true.',
              ),
            matched_count: z
              .number()
              .describe('Codes matching codelist_filter before limit and offset are applied.'),
            returned_count: z.number().describe('Codes returned in this dimension page.'),
            offset: z.number().describe('Matching codes skipped before this dimension page.'),
            next_offset: z
              .number()
              .optional()
              .describe('Offset for the next page when later matching codes remain.'),
          })
          .describe('A single dimension with its codelist or published availability coverage.'),
      )
      .describe(
        'All dimension previews, or the one selected dimension page. Empty when a hierarchy page is selected.',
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
      reason: 'dimension_not_found',
      code: JsonRpcErrorCode.ValidationError,
      when: 'dimension_id does not match a dimension in the selected dataflow',
      severity: 'warning',
      recovery: 'Use an exact dimension ID returned by imf_get_database for this dataflow.',
    },
    {
      reason: 'structure_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'api.imf.org returns non-200 on the DSD endpoint',
      retryable: true,
      recovery: 'Retry after a short wait; the IMF SDMX 3.0 portal is occasionally slow.',
    },
    {
      reason: 'dataflow_list_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The dataflow catalog that dataflow_id is resolved against could not be fetched — fires before the DSD lookup is attempted',
      retryable: true,
      // Raised inside ImfSdmxService.fetchDataflows() and re-thrown untouched.
      thrownBy: 'service',
      recovery:
        'Retry in a few moments; the IMF SDMX 3.0 portal is intermittently unavailable and the catalog is cached for an hour once it succeeds.',
    },
    {
      reason: 'key_dimension_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: "Number of dot-separated segments in key does not match the dataflow's DSD dimension count",
      severity: 'warning',
      thrownBy: 'service',
      recovery:
        'Call imf_get_database to get the correct key_format for this dataflow, then reconstruct the key.',
    },
    {
      reason: 'empty_key_segment',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A dot-separated position in key is empty or blank, or holds only empty + members (USA.NGDP_RPCH.+), which matches no series upstream',
      severity: 'warning',
      thrownBy: 'service',
      recovery:
        'Put * at that position to match every code there, or a code from imf_get_database to pin it.',
    },
    {
      reason: 'wildcard_in_code_list',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A key position combines * with other codes in a + list, where the portal ignores the * and returns only the listed codes',
      severity: 'warning',
      thrownBy: 'service',
      recovery:
        'Use * alone at that position to match every code there, or list the wanted codes joined with +.',
    },
    {
      reason: 'invalid_key_code',
      code: JsonRpcErrorCode.ValidationError,
      when: "A key code is not in its dimension's codelist, checked before the availability request",
      severity: 'warning',
      thrownBy: 'service',
      recovery:
        "Replace each named code with one from its dimension's codelist — a suggested code, or one found with imf_get_database using dimension_id and codelist_filter.",
    },
    {
      reason: 'key_too_long',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The IMF portal refused the availability request because its URL is too long — a + list of a few hundred codes at one position',
      severity: 'warning',
      thrownBy: 'service',
      recovery:
        'Put * at the position the message names to match every code there, or split its codes across several calls.',
    },
    {
      reason: 'availability_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Availability was requested with key or available_only and the coverage constraint cannot be fetched or parsed',
      retryable: true,
      recovery:
        'Retry in a few moments; the IMF availability endpoint did not return usable coverage.',
    },
    {
      reason: 'hierarchy_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The selected hierarchy or its codelist references could not be resolved',
      retryable: true,
      recovery:
        'Retry the selected dimension lookup, or omit hierarchy_id for ordinary codelist paging.',
    },
    {
      reason: 'hierarchy_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No advertised hierarchy for the selected dimension matches hierarchy_id',
      recovery:
        'Call imf_get_database for the selected dimension and use an advertised hierarchy reference.',
    },
    {
      reason: 'hierarchy_ambiguous',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The hierarchy ID matches multiple advertised hierarchy references',
      recovery: 'Use the exact hierarchy reference in agency:id(version) form.',
    },
  ],

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Explains key normalization and coverage, a filter with no matches, unresolved codelists or a page past the last match.',
      ),
    requested_limit: z
      .number()
      .optional()
      .describe(
        `The limit requested, echoed only when it exceeded the per-call maximum of ${PAGE_CAP}.`,
      ),
    applied_limit: z
      .number()
      .optional()
      .describe(
        `The limit applied to the selected dimension's page instead — the per-call maximum of ${PAGE_CAP} — echoed beside requested_limit.`,
      ),
  },

  async handler(input, ctx) {
    const svc = getImfSdmxService();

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

    let structure: Awaited<ReturnType<typeof svc.fetchDataflowStructure>>;
    try {
      structure = await svc.fetchDataflowStructure(
        dataflow.id,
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

    ctx.log.info('Dataflow structure fetched', {
      dataflowId: dataflow.id,
      dimensions: structure.dimensions.length,
    });

    const selectedDimension = input.dimension_id
      ? structure.dimensions.find((dimension) => dimension.id === input.dimension_id)
      : undefined;
    if (input.dimension_id && !selectedDimension) {
      const availableDimensions = structure.dimensions.map((dimension) => dimension.id);
      throw ctx.fail(
        'dimension_not_found',
        `Dimension '${input.dimension_id}' does not exist in dataflow '${structure.dataflowId}'`,
        {
          availableDimensions,
          recovery: {
            hint: `Use one of these dimension IDs: ${availableDimensions.join(', ')}.`,
          },
        },
      );
    }

    const limit =
      input.limit === undefined
        ? undefined
        : applyCountCap(input.limit, MAX_CODELIST_PAGE_LIMIT, 'limit', ctx);
    if (limit !== undefined && limit !== input.limit) {
      ctx.enrich({ requested_limit: input.limit, applied_limit: limit });
    }
    const pageOptions = {
      includeDefinitions: input.include_definitions,
      ...(input.codelist_filter ? { filter: input.codelist_filter } : {}),
      ...(selectedDimension && limit !== undefined ? { limit } : {}),
      ...(selectedDimension && input.offset !== undefined ? { offset: input.offset } : {}),
    };
    let availability: Awaited<ReturnType<typeof svc.fetchDataflowAvailability>> | undefined;
    const scope =
      input.key === undefined ? undefined : validateDatasetKey(input.key, structure, ctx.fail);
    if (input.available_only || scope) {
      try {
        availability = await svc.fetchDataflowAvailability(dataflow, ctx, ctx.signal, scope?.key);
      } catch (err: unknown) {
        if (ctx.signal.aborted) throw err;
        if (scope && err instanceof McpError && err.data?.reason === 'key_too_long')
          throw scope.keyTooLong();
        if (err instanceof McpError && err.data?.reason === 'availability_unavailable') throw err;
        throw ctx.fail(
          'availability_unavailable',
          `Availability coverage is unavailable for dataflow '${dataflow.id}'`,
        );
      }
    }
    let hierarchies: z.infer<typeof hierarchyReference>[] | null = null;
    if (selectedDimension?.codelistRef) {
      try {
        hierarchies = await svc.fetchHierarchyParents(
          selectedDimension.codelistRef,
          ctx,
          input.hierarchy_id ? undefined : HIERARCHY_ENRICHMENT_BUDGET_MS,
        );
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        ctx.log.debug('Hierarchy references unavailable', { dimensionId: selectedDimension.id });
      }
    }
    let hierarchy: z.infer<typeof hierarchyPage> | undefined;
    let hierarchyTruncated = false;
    if (input.hierarchy_id) {
      if (hierarchies === null) throw ctx.fail('hierarchy_unavailable');
      const matches = hierarchies.filter(
        (ref) => ref.id === input.hierarchy_id || hierarchySelector(ref) === input.hierarchy_id,
      );
      const [selected] = matches;
      if (!selected) throw ctx.fail('hierarchy_not_found');
      if (matches.length > 1) throw ctx.fail('hierarchy_ambiguous');
      let tree: Awaited<ReturnType<typeof svc.fetchHierarchy>>;
      try {
        tree = await svc.fetchHierarchy(
          { id: selected.id, agencyId: selected.agency_id, version: selected.version },
          ctx,
        );
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        throw ctx.fail('hierarchy_unavailable');
      }
      const {
        codelist: rows,
        codelist_truncated,
        ...counts
      } = projectCodeRows(tree.rows, pageOptions);
      hierarchy = {
        reference: tree.reference,
        rows: input.include_definitions
          ? rows
          : rows.map(({ definition: _definition, ...row }) => row),
        ...counts,
      };
      hierarchyTruncated = codelist_truncated;
    }
    const dimensionsToProject = hierarchy
      ? []
      : selectedDimension
        ? [selectedDimension]
        : structure.dimensions;
    const dimensions = dimensionsToProject.map((dimension) => {
      let sourceEntries = dimension.codelist;
      if (availability) {
        const byId = new Map(dimension.codelist.map((entry) => [entry.id, entry]));
        sourceEntries = (availability.available_codes[dimension.id] ?? []).map(
          (id) => byId.get(id) ?? { id, name: id, nameIsFallback: true as const },
        );
      }
      return {
        id: dimension.id,
        name: dimension.name,
        position: dimension.position,
        ...(availability ? { available_count: sourceEntries.length } : {}),
        ...projectCodelist(sourceEntries, pageOptions),
      };
    });

    const notices = scope?.notices ?? [];
    if (scope && availability?.series_count === 0) {
      notices.push(
        'No series match this key. Broaden the key or omit it and set available_only=true to check the whole dataflow.',
      );
    } else if (scope) {
      notices.push(
        'Codes are listed by dimension. Their presence does not guarantee every combination exists.',
      );
    }

    /**
     * An empty codelist has two causes that render identically but need opposite
     * next steps — broaden the filter, or choose another dimension/dataflow. The notice
     * names which one applies; the codelist_filter echo lets format() do the same
     * per dimension.
     */
    if (
      input.codelist_filter &&
      dimensions.some((dimension) => dimension.unfiltered_count > 0) &&
      dimensions.every((dimension) => dimension.matched_count === 0)
    ) {
      const counts = dimensions
        .map((dimension) => `${dimension.id} (${dimension.unfiltered_count})`)
        .join(', ');
      notices.push(
        `No codes matched codelist_filter "${input.codelist_filter}" in any dimension. ` +
          `Unfiltered entry counts: ${counts}. ` +
          `Every word must appear in a code's ID or name — try fewer or shorter words, or omit codelist_filter to browse the first ${CODELIST_PREVIEW_LIMIT} entries per dimension.`,
      );
    } else {
      const unresolved = availability
        ? []
        : dimensions
            .filter((dimension) => dimension.unfiltered_count === 0)
            .map((dimension) => dimension.id);
      if (unresolved.length > 0) {
        notices.push(
          `No codelist resolved for ${unresolved.join(', ')} — this response lists no codes for ${unresolved.length === 1 ? 'that position' : 'those positions'} of the key. ` +
            'Check another dimension or dataflow; the structure did not provide codes for this position.',
        );
      } else if (
        selectedDimension &&
        dimensions[0]?.matched_count &&
        dimensions[0].returned_count === 0
      ) {
        notices.push(
          `offset ${dimensions[0].offset} is past the end of ${dimensions[0].matched_count} matching code(s) for ${selectedDimension.id}; request a smaller offset.`,
        );
      }
    }
    if (notices.length) ctx.enrich.notice(notices.join(' '));

    return {
      dataflow_id: structure.dataflowId,
      agency_id: structure.agencyId,
      version: structure.version,
      ...(structure.dsdVersion ? { dsd_version: structure.dsdVersion } : {}),
      ...(structure.dsdId ? { structure_ref: structure.dsdId } : {}),
      name: structure.name,
      ...(structure.description ? { description: structure.description } : {}),
      ...(input.codelist_filter ? { codelist_filter: input.codelist_filter } : {}),
      ...(availability
        ? {
            available_only: true as const,
            ...(scope ? { key: scope.key } : {}),
            series_count: availability.series_count,
            time_period_start: availability.time_period_start,
            time_period_end: availability.time_period_end,
          }
        : {}),
      ...(input.dimension_id ? { dimension_id: input.dimension_id } : {}),
      ...(selectedDimension ? { hierarchies } : {}),
      ...(hierarchy ? { hierarchy } : {}),
      key_format: structure.keyFormat,
      truncated: hierarchyTruncated || dimensions.some((dimension) => dimension.codelist_truncated),
      dimensions,
      source: `Source: International Monetary Fund, ${structure.name}, ${IMF_DATA_PORTAL}`,
    };
  },

  format: (result) => {
    const lines: string[] = [];
    lines.push(`## ${result.name}`);
    lines.push(
      `**Dataflow:** ${result.dataflow_id} | **Agency:** ${result.agency_id} | **Version:** ${result.version}`,
    );
    if (result.structure_ref || result.dsd_version) {
      const dsdParts: string[] = [];
      if (result.structure_ref) dsdParts.push(`**Structure:** ${result.structure_ref}`);
      if (result.dsd_version) dsdParts.push(`**DSD version:** ${result.dsd_version}`);
      lines.push(dsdParts.join(' | '));
    }
    if (result.description) lines.push(`\n${result.description}`);
    if (result.available_only) {
      if (result.key) lines.push(`**Availability key:** \`${result.key}\``);
      if (result.series_count === undefined) {
        throw new Error('available_only output requires series_count');
      }
      lines.push(
        `**Availability coverage:** true — ${result.series_count.toLocaleString()} series published.`,
      );
      lines.push(
        `**Available time range:** ${result.time_period_start ?? 'unknown'} – ${result.time_period_end ?? 'unknown'}`,
      );
    }
    if (result.codelist_filter) {
      lines.push(
        `**Codelist filter:** \`${result.codelist_filter}\` — applied before paging${result.available_only ? ' and after availability filtering' : ''}.`,
      );
    }
    if (result.dimension_id) lines.push(`**Selected dimension:** \`${result.dimension_id}\``);
    if (result.truncated) {
      lines.push('**Truncated:** true — matching entries were omitted outside the returned page.');
    }
    lines.push(`\n**Key format:** \`${result.key_format}\``);
    if (result.hierarchies !== undefined && result.dimension_id) {
      lines.push(...formatHierarchy(result.hierarchies, result.hierarchy, result.dimension_id));
    }
    if (result.dimensions.length > 0) lines.push('\n### Dimensions\n');

    for (const dim of result.dimensions) {
      lines.push(`#### ${dim.id} (position ${dim.position})`);
      lines.push(`**Name:** ${dim.name}`);
      if (result.available_only) {
        if (dim.available_count === undefined) {
          throw new Error('available_only dimension output requires available_count');
        }
        lines.push(
          `**Availability page:** ${dim.returned_count} returned from offset ${dim.offset}; ${dim.available_count} available before filtering (${dim.unfiltered_count} source entries); ${dim.matched_count} matched.`,
        );
      } else {
        lines.push(
          `**Codelist page:** ${dim.returned_count} returned from offset ${dim.offset}; ${dim.matched_count} matched; ${dim.unfiltered_count} before filtering.`,
        );
      }
      if (dim.codelist.length > 0) {
        lines.push('**Codes:**');
        if (dim.codelist.some((code) => code.definition !== undefined)) {
          lines.push(`\n\`\`\`json\n${JSON.stringify(dim.codelist, null, 2)}\n\`\`\``);
        } else
          for (const code of dim.codelist) {
            lines.push(`- \`${code.id}\` — ${code.name}`);
          }
        if (dim.next_offset !== undefined) {
          lines.push(
            `_(more matches remain — call imf_get_database with ${result.key ? 'the same key and filters, ' : ''}dimension_id="${dim.id}" and offset=${dim.next_offset}; each call returns at most ${MAX_CODELIST_PAGE_LIMIT} codes)_`,
          );
        }
      } else if (dim.matched_count > 0) {
        lines.push(
          `_(offset ${dim.offset} is past the end of ${dim.matched_count} matching codes)_`,
        );
      } else if (result.codelist_filter && dim.unfiltered_count > 0) {
        // The two empty causes need opposite next steps, so they render as
        // different lines. What to do about each is stated once — in the filter
        // header above, or in the enrichment notice — not repeated per dimension.
        lines.push(`_(no matches for codelist_filter \`${result.codelist_filter}\`)_`);
      } else if (result.available_only) {
        lines.push('_(no published coverage reported for this dimension)_');
      } else {
        lines.push('_(no codelist resolved — see notice)_');
      }
      lines.push('');
    }

    lines.push(`_${result.source}_`);

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
