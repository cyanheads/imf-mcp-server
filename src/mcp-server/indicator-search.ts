/**
 * @fileoverview Check each matching indicator against that flow's published codes.
 * @module mcp-server/indicator-search
 */
import type { Context } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { ImfSdmxService } from '@/services/imf-sdmx/imf-sdmx-service.js';
import { mapPortal } from '@/services/imf-sdmx/indicator-index.js';
import type { Dataflow } from '@/services/imf-sdmx/types.js';
import { createFilterMatcher } from './codelist-page.js';

/** The same flow identity can share its DSD with a sibling that publishes different codes. */
export async function searchIndicators(
  service: ImfSdmxService,
  catalog: Dataflow[],
  flows: Dataflow[],
  filter: string,
  ctx: Context,
) {
  const index = await service.fetchIndicatorIndex(catalog, flows, ctx);
  const dimensions = new Map(index.dimensions);
  const matches = createFilterMatcher(filter);
  const lists = new Map(
    index.lists.map(([key, codes]) => [
      key,
      new Map(codes.filter(matches).map(({ id, name }) => [id, { id, name }])),
    ]),
  );
  const unknown: string[] = [];
  const candidates = flows.flatMap((flow) => {
    const item = flow.structure ? dimensions.get(flow.structure) : undefined;
    if (item === null) return [];
    const codes = item && lists.get(item.list);
    if (!item || !codes) {
      unknown.push(`${flow.agencyId}:${flow.id}(${flow.version})`);
      return [];
    }
    return codes.size ? [{ flow, dimension: item.dimension, codes }] : [];
  });

  const results = await mapPortal(candidates, async ({ flow, dimension, codes }) => {
    ctx.signal.throwIfAborted();
    let ids: string[] | undefined;
    try {
      const coverage = await service.fetchDataflowAvailability(flow, ctx, ctx.signal);
      if (coverage.series_count === 0) return;
      ids = coverage.available_codes[dimension];
    } catch (error) {
      if (
        ctx.signal.aborted ||
        !(error instanceof McpError && error.data?.reason === 'availability_unavailable')
      )
        throw error;
    }
    if (!ids?.length)
      return {
        flow,
        indicator_dimension: dimension,
        indicator_verified: false as const,
        indicator_matches: [...codes.values()].slice(0, 5),
      };
    const published = ids.flatMap((id) => codes.get(id) ?? []);
    if (!published.length) return;
    return {
      flow,
      indicator_dimension: dimension,
      indicator_verified: true as const,
      indicator_match_count: published.length,
      indicator_matches: published.slice(0, 5),
    };
  });
  ctx.signal.throwIfAborted();
  const matched = new Map(
    results.flatMap((result) => {
      if (!result) return [];
      const { flow, ...fields } = result;
      return [[flow, fields] as const];
    }),
  );
  if (unknown.length && !matched.size)
    throw serviceUnavailable(
      'IMF indicator metadata is incomplete. The search could not establish whether any dataflow matches.',
      {
        reason: 'indicator_index_unavailable',
        retryable: true,
      },
    );
  const unverified = [...matched].flatMap(([flow, fields]) =>
    fields.indicator_verified ? [] : [`${flow.agencyId}:${flow.id}(${flow.version})`],
  );
  const notices: string[] = [];
  if (unknown.length)
    notices.push(
      `Partial indicator search. Metadata unavailable for ${unknown.join(', ')}. Totals exclude these flows. Retry to check them.`,
    );
  if (unverified.length)
    notices.push(
      `Publication unverified for ${unverified.join(', ')}. These entries show codelist candidates only.`,
    );
  if (matched.size)
    notices.push(
      `To continue, call imf_get_database with the entry's id as dataflow_id, agency_id, version, indicator_dimension as dimension_id, available_only=true and codelist_filter=${JSON.stringify(filter)}.`,
    );
  else
    notices.push(
      'No matching indicators found in the searchable dataflows. Try fewer words or use filter to include flows without an indicator dimension, such as CPI.',
    );
  return { matched, notice: notices.join(' ') };
}
