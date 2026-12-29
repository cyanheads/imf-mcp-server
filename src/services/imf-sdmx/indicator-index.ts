/**
 * @fileoverview Join versioned indicator metadata in batches across the IMF catalog.
 * @module services/imf-sdmx/indicator-index
 */
import { type Context, z } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { conventionKeys, resolveVersion, structureReference } from './structure-reference.js';
import type { ArtefactRef, CodelistEntry, Dataflow } from './types.js';

const identity = z.object({ agencyID: z.string(), id: z.string(), version: z.string() });
type Identity = z.infer<typeof identity>;
const enumeration = z.object({ enumeration: z.string().optional() }).optional();
const dimension = z.object({
  id: z.string(),
  conceptIdentity: z.string().optional(),
  localRepresentation: enumeration,
});
const structures = z.object({
  data: z.object({
    dataStructures: z.array(
      identity.extend({
        dataStructureComponents: z.object({
          dimensionList: z.object({ dimensions: z.array(dimension) }),
        }),
      }),
    ),
  }),
});
const stubs = z.object({ data: z.object({ codelists: z.array(identity) }) });
const concepts = z.object({
  data: z.object({
    conceptSchemes: z.array(
      identity.extend({
        concepts: z.array(z.object({ id: z.string(), coreRepresentation: enumeration })),
      }),
    ),
  }),
});
const codelists = z.object({
  data: z.object({
    codelists: z.array(
      identity.extend({
        codes: z
          .array(
            z.object({ id: z.string(), names: z.object({ en: z.string().optional() }).optional() }),
          )
          .optional(),
      }),
    ),
  }),
});
/** Dimensions that name what a flow measures. CPI has none: its flow is the measure. */
const searchable = new Set([
  'INDICATOR',
  'SERIES',
  'STO',
  'QUESTION',
  'PRODUCTION_INDEX',
  'SUB_TYPE',
]);

/** Each shared DSD points to one codelist. Null confirms a DSD has no searchable dimension. */
export interface IndicatorIndex {
  dimensions: Array<[string, { dimension: string; list: string } | null]>;
  lists: Array<[string, CodelistEntry[]]>;
}

function key(item: Identity) {
  return `${item.agencyID}:${item.id}(${item.version})`;
}

function versions<T extends Identity>(items: T[], ref: ArtefactRef) {
  return items.filter((item) => item.agencyID === ref.agencyId && item.id === ref.id);
}

/** Preserve input order while sharing a bounded set of workers across portal requests. */
export async function mapPortal<T, U>(items: T[], read: (item: T) => Promise<U>) {
  const results: U[] = [];
  const tasks = items.entries();
  await Promise.all(
    Array.from({ length: Math.min(4, items.length) }, async () => {
      for (const [index, item] of tasks) results[index] = await read(item);
    }),
  );
  return results;
}

/** Keep each URL below the portal path limit. */
function batches<T>(values: T[]) {
  const parts: T[][] = [];
  for (let i = 0; i < values.length; i += 10) parts.push(values.slice(i, i + 10));
  return parts;
}

/** Listed versions apply to every listed ID, so codelists sharing a batch share one version. */
function versionBatches(refs: ArtefactRef[]) {
  const byVersion = new Map<string, ArtefactRef[]>();
  for (const ref of refs) byVersion.set(ref.version, [...(byVersion.get(ref.version) ?? []), ref]);
  return [...byVersion.values()].flatMap(batches);
}
function segment(ids: string[]) {
  return [...new Set(ids)].map(encodeURIComponent).join(',');
}

/**
 * Indicator metadata for `flows`. A missing entry is unknown. The dimension map is kept
 * only when it covers the catalog, and each codelist as it arrives, so a call the budget
 * cut short leaves the next one less to read.
 */
export async function indicatorIndex(
  catalog: Dataflow[],
  flows: Dataflow[],
  ctx: Context,
  read: (path: string) => Promise<unknown>,
): Promise<IndicatorIndex> {
  const cacheKey = 'imf/indicator-index/v1';
  const references = [...new Set(catalog.map((flow) => flow.structure))];
  ctx.signal.throwIfAborted();
  async function load<T>(path: string, schema: z.ZodType<T>) {
    ctx.signal.throwIfAborted();
    try {
      return schema.parse(await read(path));
    } catch (error) {
      if (ctx.signal.aborted || !(error instanceof McpError || error instanceof z.ZodError))
        throw error;
      ctx.log.debug('Indicator metadata batch unavailable', { kind: path.split('/')[0] });
      return;
    }
  }
  /** Read just the codelists these flows use, from the store or the portal. */
  async function withLists(dimensions: IndicatorIndex['dimensions']): Promise<IndicatorIndex> {
    const byUrn = new Map(dimensions);
    const names = new Set(
      flows.flatMap((flow) => (flow.structure && byUrn.get(flow.structure)?.list) || []),
    );
    const lists: IndicatorIndex['lists'] = [];
    const missing: ArtefactRef[] = [];
    const listKey = (ref: ArtefactRef) =>
      `imf/indicator-codes/v1/${ref.agencyId}/${ref.id}/${ref.version}`;
    for (const name of names) {
      const ref = structureReference(`Codelist=${name}`, 'Codelist');
      if (!ref) continue;
      const codes = await ctx.state.get<CodelistEntry[]>(listKey(ref));
      if (codes) lists.push([name, codes]);
      else missing.push(ref);
    }
    await mapPortal(versionBatches(missing), async (group) => {
      const [first] = group;
      if (!first) return;
      const path = `codelist/*/${segment(group.map(({ id }) => id))}/${encodeURIComponent(first.version)}`;
      const result = await load(path, codelists);
      // The agency wildcard can answer with another agency's codelist of the same ID.
      for (const ref of group) {
        const name = key({ agencyID: ref.agencyId, id: ref.id, version: ref.version });
        const codes = result?.data.codelists.find((item) => key(item) === name)?.codes;
        if (!codes?.length) continue;
        const entries: CodelistEntry[] = codes.map((code) => ({
          id: code.id,
          name: code.names?.en ?? code.id,
          ...(code.names?.en === undefined ? { nameIsFallback: true as const } : {}),
        }));
        lists.push([name, entries]);
        await ctx.state.set(listKey(ref), entries, { ttl: 3600 });
      }
    });
    ctx.signal.throwIfAborted();
    return { dimensions, lists };
  }

  const cached = await ctx.state.get<IndicatorIndex['dimensions']>(cacheKey);
  if (cached) {
    const covered = new Set(cached.map(([urn]) => urn));
    if (references.every((urn) => urn && covered.has(urn))) return withLists(cached);
  }
  const [dsdResponse, stubResponse] = await Promise.all([
    load('datastructure/*/*/*', structures),
    load('codelist/*/*/*?detail=allstubs', stubs),
  ]);
  const dsds = dsdResponse?.data.dataStructures ?? [];
  const lists = stubResponse?.data.codelists ?? [];
  const dimensions: IndicatorIndex['dimensions'] = [];
  const pending = references.flatMap((urn) => {
    const ref = structureReference(urn, 'DataStructure');
    if (!urn || !ref) return [];
    const options = versions(dsds, ref);
    // Direct structure discovery first requests the base version, then follows the flow reference.
    const dsd =
      resolveVersion(options, ref.version.replaceAll('+', '')) ??
      resolveVersion(options, ref.version);
    const dims = dsd?.dataStructureComponents.dimensionList.dimensions;
    if (!dsd || !dims?.length) return [];
    const dim = dims.find((item) => searchable.has(item.id));
    if (!dim) {
      dimensions.push([urn, null]);
      return [];
    }
    return [
      {
        urn,
        dsd,
        dim,
        local: structureReference(dim.localRepresentation?.enumeration, 'Codelist'),
        concept: structureReference(dim.conceptIdentity, 'Concept'),
      },
    ];
  });
  const schemeIds = new Set(
    pending.flatMap(({ local, concept }) => (!local && concept ? [concept.id] : [])),
  );
  const schemes = (
    await mapPortal(batches([...schemeIds]), async (ids) => {
      const result = await load(`conceptscheme/*/${segment(ids)}/*`, concepts);
      return result?.data.conceptSchemes ?? [];
    })
  ).flat();
  for (const { urn, dsd, dim, local, concept } of pending) {
    let ref = local;
    if (!ref && concept) {
      const scheme = resolveVersion(versions(schemes, concept), concept.version);
      const item = scheme?.concepts.find((c) => c.id === concept.conceptId);
      if (!item) continue;
      ref = structureReference(item.coreRepresentation?.enumeration, 'Codelist');
    }
    let list: Identity | undefined;
    if (ref) list = resolveVersion(versions(lists, ref), ref.version);
    else {
      for (const name of conventionKeys(dsd.id, dim.id, concept?.conceptId)) {
        const candidates = lists.filter((item) => item.id === name);
        if (candidates.length === 1) list = candidates[0];
        if (candidates.length) break;
      }
    }
    if (!list) continue;
    dimensions.push([urn, { dimension: dim.id, list: key(list) }]);
  }
  ctx.signal.throwIfAborted();
  if (dimensions.length === references.length)
    await ctx.state.set(cacheKey, dimensions, { ttl: 3600 });
  return withLists(dimensions);
}
