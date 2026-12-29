/**
 * @fileoverview Tool: imf_list_databases — list IMF SDMX dataflows available on the portal,
 * one page at a time. The catalog is a discovery surface, so entries carry a
 * short description and the page is bounded by limit/offset; the full text of a
 * description lives on imf_get_database and the imf://database/{dataflow_id}
 * resource, for the one dataflow a caller picks.
 * @module mcp-server/tools/definitions/imf-list-databases.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { areLimitsClamped } from '@/config/server-config.js';
import { createFilterMatcher } from '@/mcp-server/codelist-page.js';
import { applyCountCap, countInput } from '@/mcp-server/count-limit.js';
import { searchIndicators } from '@/mcp-server/indicator-search.js';
import {
  blankAsUnset,
  blankAsUnsetBoolean,
  blankAsUnsetNumber,
} from '@/mcp-server/optional-input.js';
import { getImfSdmxService } from '@/services/imf-sdmx/imf-sdmx-service.js';

const VINTAGE_PATTERN = /VINTAGE/i;

/** Default page size. */
const DEFAULT_LIMIT = 50;

/** Largest page one call returns, four times the whole catalog (237 dataflows, vintages included, 2026-12-15). */
const MAX_LIMIT = 1_000;

/** The page cap as descriptions print it. */
const PAGE_CAP = MAX_LIMIT.toLocaleString('en-US');

/**
 * Longest description this listing carries per dataflow. Descriptions run to a
 * median of ~340 characters and a maximum past 1,500, which made an unfiltered
 * catalog cost more than the query it exists to set up. The cut is safe because
 * the untruncated text stays searchable through `filter` and is returned in full
 * by imf_get_database for the dataflow the caller settles on.
 */
const DESCRIPTION_PREVIEW_CHARS = 200;

/** Cut a description to the preview length, marking it so a reader knows text follows. */
function previewDescription(description: string): string {
  if (description.length <= DESCRIPTION_PREVIEW_CHARS) return description;
  return `${description.slice(0, DESCRIPTION_PREVIEW_CHARS).trimEnd()}…`;
}

export const imfListDatabases = tool('imf_list_databases', {
  description:
    'List IMF SDMX dataflows available on the portal. ' +
    'Entry point for every query: imf_get_database and imf_query_dataset both require a dataflow id obtained here. ' +
    'Vintage (historical snapshot) dataflows such as WEO_2025_OCT_VINTAGE are excluded by default; set include_vintages=true to include them. ' +
    `Results are paged — ${DEFAULT_LIMIT} per call by default and at most ${PAGE_CAP}, adjustable with limit and offset — and total_count ` +
    'reports how many dataflows matched. Pages sort by ID, agency, and version. Descriptions are shortened here; imf_get_database returns ' +
    'the full text for a single dataflow.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  input: z.object({
    filter: blankAsUnset(z.string().trim().min(1).optional()).describe(
      'Optional words to filter results by, split on spaces and commas. A dataflow matches when every word ' +
        'appears somewhere in its ID, name, or full description. Searches ignore case, accents, quote style and, in prose, dashes between letters. ' +
        'Example: "exchange rate" returns ER and related dataflows; "WEO outlook" returns WEO and the regional outlooks built on it.',
    ),
    indicator_filter: blankAsUnset(z.string().trim().min(1).optional()).describe(
      'Search published indicator IDs and names using codelist_filter matching, e.g. "unemployment". Combines with filter and include_vintages before paging. Searches INDICATOR, or SERIES (SDG), STO (NA_MAIN), QUESTION (CSR), PRODUCTION_INDEX (PI) and SUB_TYPE (FFS). Use filter for flows without these dimensions, such as CPI.',
    ),
    include_vintages: blankAsUnsetBoolean(z.boolean().default(false)).describe(
      'Include vintage (historical snapshot) dataflows such as WEO_2025_OCT_VINTAGE. ' +
        'Default false — vintages are excluded to keep the discovery surface clean.',
    ),
    limit: blankAsUnsetNumber(countInput(MAX_LIMIT).default(DEFAULT_LIMIT)).describe(
      areLimitsClamped()
        ? `Maximum dataflows to return in this call. Default ${DEFAULT_LIMIT}; one call returns at most ${PAGE_CAP}, so a larger limit returns ${PAGE_CAP} and echoes requested_limit and applied_limit. total_count reports how many matched, so a partial page is always recognizable as one.`
        : `Maximum dataflows to return in this call, from 1 to ${PAGE_CAP}. Default ${DEFAULT_LIMIT}. total_count reports how many matched, so a partial page is always recognizable as one.`,
    ),
    offset: blankAsUnsetNumber(z.number().int().min(0).default(0)).describe(
      'Number of matching dataflows to skip before this page. Combine with limit to page through ' +
        'a broad or unfiltered catalog.',
    ),
  }),
  output: z.object({
    dataflows: z
      .array(
        z
          .object({
            id: z.string().describe('Dataflow identifier, e.g. WEO, BOP, CPI.'),
            agency_id: z.string().describe('Agency that publishes this dataflow, e.g. IMF.RES.'),
            version: z.string().describe('Dataflow version, e.g. 9.0.0.'),
            name: z.string().describe('Human-readable dataflow name.'),
            indicator_dimension: z
              .string()
              .optional()
              .describe('Matching dimension ID for imf_get_database.'),
            indicator_verified: z
              .boolean()
              .optional()
              .describe(
                'True for confirmed publication. False means coverage is unavailable and the preview contains unverified codelist matches.',
              ),
            indicator_match_count: z
              .number()
              .optional()
              .describe(
                'Published matching codes before the preview. Omitted for unverified matches.',
              ),
            indicator_matches: z
              .array(
                z
                  .object({
                    id: z.string().describe('Indicator code.'),
                    name: z.string().describe('Indicator label or code when unnamed.'),
                  })
                  .describe('One matching code.'),
              )
              .optional()
              .describe(
                'First five matching indicators in availability order, or codelist order when unverified.',
              ),
            description: z
              .string()
              .optional()
              .describe(
                'Short description, cut to 200 characters and ended with … when longer. ' +
                  'imf_get_database and the imf://database/{dataflow_id} resource return the full text.',
              ),
          })
          .describe('A single IMF SDMX dataflow entry.'),
      )
      .describe(
        'This page of matching dataflows; pass the id to imf_get_database to resolve dimension codelists.',
      ),
    total_count: z
      .number()
      .describe(
        'Dataflows matching the filters and include_vintages, including unverified candidates, before limit and offset are applied. ' +
          'Exceeds returned_count when more pages remain.',
      ),
    returned_count: z.number().describe('Dataflows in this page — the length of dataflows.'),
    offset: z.number().describe('Number of matching dataflows skipped before this page.'),
  }),
  errors: [
    {
      reason: 'indicator_index_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Some indicator metadata is unavailable and no match could be established',
      retryable: true,
      thrownBy: 'service',
      recovery: 'Retry in a few moments or search catalog descriptions with filter alone.',
    },
    {
      reason: 'dataflow_list_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The IMF SDMX structure endpoint that backs the dataflow catalog did not return a usable response',
      retryable: true,
      // Raised inside ImfSdmxService.fetchDataflows(), below this handler.
      thrownBy: 'service',
      recovery:
        'Retry in a few moments; the IMF SDMX 3.0 portal is intermittently unavailable and the catalog is cached for an hour once it succeeds.',
    },
  ],

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Indicator continuation and any unknown coverage, or guidance when no matches are returned or another page is available.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe('True when matching dataflows remain beyond this page.'),
    shown: z.number().optional().describe('Dataflows returned in this page.'),
    cap: z.number().optional().describe('The limit that bounded this page.'),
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
        `The limit applied to this page instead — the per-call maximum of ${PAGE_CAP} — echoed beside requested_limit.`,
      ),
  },

  async handler(input, ctx) {
    const svc = getImfSdmxService();
    /** Keep the cached catalog order for dataflow variant resolution. */
    const catalog = await svc.fetchDataflows(ctx);
    let dataflows = catalog.toSorted(
      (a, b) =>
        a.id.localeCompare(b.id, 'en') ||
        a.agencyId.localeCompare(b.agencyId, 'en') ||
        a.version.localeCompare(b.version, 'en'),
    );

    // Filter vintages
    if (!input.include_vintages) {
      dataflows = dataflows.filter((df) => !VINTAGE_PATTERN.test(df.id));
    }

    // Capture total before the text filter — used in empty-result notice.
    const totalBeforeFilter = dataflows.length;

    if (input.filter) {
      const matchesFilter = createFilterMatcher(input.filter);
      dataflows = dataflows.filter(matchesFilter);
    }

    const search =
      input.indicator_filter && dataflows.length
        ? await searchIndicators(svc, catalog, dataflows, input.indicator_filter, ctx)
        : undefined;
    if (search) dataflows = dataflows.filter((flow) => search.matched.has(flow));
    const totalCount = dataflows.length;
    const limit = applyCountCap(input.limit, MAX_LIMIT, 'limit', ctx);
    const page = dataflows.slice(input.offset, input.offset + limit);
    const capped = limit !== input.limit;
    if (capped) ctx.enrich({ requested_limit: input.limit, applied_limit: limit });

    ctx.log.info('Dataflows listed', {
      total: totalCount,
      returned: page.length,
      offset: input.offset,
      filter: input.filter,
    });

    const mappedDataflows = page.map((df) => ({
      id: df.id,
      agency_id: df.agencyId,
      version: df.version,
      name: df.name,
      ...search?.matched.get(df),
      ...(df.description ? { description: previewDescription(df.description) } : {}),
    }));

    const indicatorNotice = search ? ` ${search.notice}` : '';
    if (!search && input.filter && totalCount === 0) {
      const browseAll = input.include_vintages
        ? `browse all ${totalBeforeFilter} dataflows, historical snapshot entries included.`
        : `browse all ${totalBeforeFilter} non-vintage dataflows. Set include_vintages=true to include historical snapshot entries.`;
      ctx.enrich.notice(
        `No dataflows matched filter "${input.filter}". Every word must appear in the ID, name, or description — try fewer or shorter words, or omit filter to ${browseAll}`,
      );
    } else if (totalCount > 0 && input.offset >= totalCount) {
      ctx.enrich.notice(
        `offset ${input.offset} is past the end of ${totalCount} matching dataflow(s) — request a smaller offset to see them.${indicatorNotice}`,
      );
    } else if (input.offset + page.length < totalCount) {
      // A page that does not say it is one reads as the whole catalog. Only
      // offer a bigger page when one is available — pointing a caller already
      // at the per-call maximum back at `limit` sends them at the one control
      // that cannot move.
      const raiseLimit = limit < MAX_LIMIT ? ` raise limit (max ${MAX_LIMIT}),` : '';
      const capClause = capped
        ? `limit ${input.limit} is above the per-call maximum of ${MAX_LIMIT}, so this page holds ${limit}. `
        : '';
      ctx.enrich.truncated({
        shown: page.length,
        cap: limit,
        guidance: `${capClause}Showing ${input.offset + 1}–${input.offset + page.length} of ${totalCount} matching dataflows. Call again with offset=${input.offset + page.length} for the next page,${raiseLimit} or narrow with filter.${indicatorNotice}`,
      });
    } else if (search) {
      ctx.enrich.notice(search.notice);
    }

    return {
      dataflows: mappedDataflows,
      total_count: totalCount,
      returned_count: page.length,
      offset: input.offset,
    };
  },

  format: (result) => {
    // The page bounds ride the heading — a bare count beside a shorter list is
    // how a page gets mistaken for the whole catalog.
    const lines: string[] = [
      `**${result.total_count} dataflow${result.total_count === 1 ? '' : 's'} matched** — ` +
        `${result.returned_count} in this page, from offset ${result.offset}\n`,
    ];
    for (const df of result.dataflows) {
      lines.push(`### ${df.id}`);
      lines.push(`**Agency:** ${df.agency_id} | **Version:** ${df.version}`);
      lines.push(`**Name:** ${df.name}`);
      if (df.description) lines.push(df.description);
      if (df.indicator_matches) {
        lines.push(
          `**${df.indicator_dimension}** — ${df.indicator_verified ? `${df.indicator_match_count} published matches (verified)` : 'unverified candidates'}`,
        );
        lines.push(`\n\`\`\`json\n${JSON.stringify(df.indicator_matches, null, 2)}\n\`\`\``);
      }
      lines.push('');
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
