/** Contract checks through the actual DSD, codelist, availability and cache readers. */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { imfGetDatabase } from '@/mcp-server/tools/definitions/imf-get-database.tool.js';
import { imfListDatabases } from '@/mcp-server/tools/definitions/imf-list-databases.tool.js';
import { initImfSdmxService } from '@/services/imf-sdmx/imf-sdmx-service.js';

const identity = { agencyID: 'IMF', version: '1.0.0' };
const flow = (id: string, dsd = 'DSD_BOP') => ({
  ...identity,
  id,
  structure: `DataStructure=IMF:${dsd}(1.0+.0)`,
  names: { en: 'Sub-Saharan Africa' },
  descriptions: { en: `${'long '.repeat(50)}CO2` },
});
const flows = [flow('IIP'), flow('BOP'), flow('BOP_VINTAGE'), flow('CPI', 'DSD_CPI'), flow('A-B')];
const dimension = { id: 'INDICATOR', conceptIdentity: 'Concept=IMF:CS_BOP(1.0+.0).ID' };
const list = { ...identity, id: 'CL_BOP_INDICATOR', version: '10.1.0' };
const codes = [
  ...Array.from({ length: 7 }, (_, i) => ({
    id: String(i),
    names: { en: 'Non-performing loans' },
    descriptions: { en: 'Full definition\n*More* | details' },
  })),
  { id: 'SDA1', names: { en: 'Travel' }, descriptions: { en: ' Travel ' } },
  { id: 'AFG', names: { en: 'Afghanistan' } },
  { id: 'A-B' },
];
const conceptSchemes = [
  {
    ...identity,
    id: 'CS_BOP',
    concepts: [
      { id: 'ID', coreRepresentation: { enumeration: 'Codelist=IMF:CL_BOP_INDICATOR(10.0+.0)' } },
    ],
  },
];
const dataStructures = [
  {
    ...identity,
    id: 'DSD_BOP',
    dataStructureComponents: { dimensionList: { dimensions: [dimension] } },
  },
  {
    ...identity,
    id: 'DSD_CPI',
    dataStructureComponents: { dimensionList: { dimensions: [{ id: 'INDEX_TYPE' }] } },
  },
];
const requests: string[] = [];
let unavailable = false;
function route(input: Parameters<typeof fetch>[0]) {
  const url = new URL(input instanceof Request ? input.url : input);
  requests.push(url.pathname);
  if (url.pathname.includes('availableconstraint')) {
    if (unavailable) return new Response('unavailable', { status: 404 });
    const published = url.pathname.includes(',BOP')
      ? ['6', '5', '4', '3', '2', '1', '0', 'A-B', 'F-G']
      : ['AFG'];
    return new Response(
      `<com:Annotation id="series_count"><com:AnnotationTitle>9</com:AnnotationTitle></com:Annotation><com:KeyValue id="INDICATOR">${published.map((id) => `<com:Value>${id}</com:Value>`).join('')}</com:KeyValue>`,
    );
  }
  if (url.pathname.endsWith('/dataflow')) return Response.json({ data: { dataflows: flows } });
  if (url.pathname.includes('/datastructure/'))
    return Response.json({
      data: {
        dataStructures,
        ...(url.searchParams.has('references')
          ? { conceptSchemes, codelists: [{ ...list, codes }] }
          : {}),
      },
    });
  if (url.pathname.includes('/conceptscheme/')) return Response.json({ data: { conceptSchemes } });
  if (url.pathname.includes('/codelist/'))
    return Response.json({
      data: {
        codelists: url.searchParams.has('detail')
          ? [list, { ...list, version: '10.0.0' }, { ...list, version: '11.1.0' }]
          : [{ ...list, codes }],
      },
    });
  throw new Error(url.pathname);
}
beforeEach(() => {
  requests.length = 0;
  unavailable = false;
  vi.stubGlobal('fetch', vi.fn(route));
  initImfSdmxService({} as AppConfig, {} as StorageService, 'http://127.0.0.1:1', 1000);
});
afterEach(() => vi.unstubAllGlobals());
const args = { indicator_filter: 'nonperforming loans' };

it('keeps catalog-only filtering independent of the index', async () => {
  const r = await runToolContract(imfListDatabases, { filter: 'subsaharan CO₂' });
  expect(r.structuredContent).toMatchObject({ total_count: 4 });
  expect(requests).toEqual(['/structure/dataflow']);
});

it('checks publication per flow, exact compatible codelist versions, preview order and continuation', async () => {
  const r = await runToolContract(imfListDatabases, {
    ...args,
    include_vintages: true,
    filter: 'CO₂',
    limit: 1,
  });
  expect(r.structuredContent).toMatchObject({
    total_count: 2,
    returned_count: 1,
    dataflows: [
      {
        id: 'BOP',
        indicator_dimension: 'INDICATOR',
        indicator_match_count: 7,
        indicator_matches: ['6', '5', '4', '3', '2'].map((id) => ({
          id,
          name: 'Non-performing loans',
        })),
      },
    ],
  });
  for (const word of [
    'BOP',
    'INDICATOR',
    '7',
    'Non-performing loans',
    'available_only',
    'codelist_filter',
    'offset=1',
  ])
    expect(JSON.stringify(r.content)).toContain(word);
  expect(requests.some((path) => path.includes('CL_BOP_INDICATOR/10.1.0'))).toBe(true);
  expect(requests.some((path) => path.includes(',CPI,'))).toBe(false);
});

it('retains unverified candidates without a published count', async () => {
  unavailable = true;
  const r = await runToolContract(imfListDatabases, { ...args, filter: 'BOP' });
  expect(r.structuredContent).toMatchObject({
    total_count: 1,
    dataflows: [{ id: 'BOP', indicator_verified: false }],
  });
  expect(r.structuredContent).not.toHaveProperty('dataflows.0.indicator_match_count');
  expect(JSON.stringify(r.content)).toContain('unverified');
});

it('discloses missing structures and retries incomplete metadata instead of caching it', async () => {
  const ctx = createMockContext({ errors: imfListDatabases.errors });
  const search = () => imfListDatabases.handler(imfListDatabases.input.parse(args), ctx);
  vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.includes('/datastructure/'))
      return Response.json({ data: { dataStructures: [dataStructures[0]] } });
    return route(input);
  });
  const partial = await runToolContract(imfListDatabases, args);
  expect(JSON.stringify(partial.content)).toContain('IMF:CPI(1.0.0)');
  expect(await search()).toMatchObject({ total_count: 1 });
  expect(await ctx.state.get('imf/indicator-index/v1')).toBeFalsy();
  vi.stubGlobal('fetch', route);
  expect(await search()).toMatchObject({ total_count: 1 });
  expect(await ctx.state.get('imf/indicator-index/v1')).toBeTruthy();
});

it('reports unusable metadata with recovery and never returns a false zero', async () => {
  vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0]) =>
    String(input).includes('conceptscheme')
      ? Response.json({ data: { conceptSchemes: [] } })
      : route(input),
  );
  const result = await runToolContract(imfListDatabases, { ...args, filter: 'BOP' });
  expect(result.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'indicator_index_unavailable',
        retryable: true,
        recovery: { hint: expect.stringContaining('filter') },
      },
    },
  });
  expect(JSON.stringify(result.content)).toContain('indicator_index_unavailable');
  const mixed = await runToolContract(imfListDatabases, args);
  expect(mixed.structuredContent).toMatchObject({
    error: { data: { reason: 'indicator_index_unavailable' } },
  });
});

it('handles DSD-local and convention references and checks no more than four flows concurrently', async () => {
  const named = [
    'SERIES',
    'STO',
    'QUESTION',
    'INDICATOR',
    'PRODUCTION_INDEX',
    'SUB_TYPE',
    'INDICATOR',
    'INDICATOR',
  ];
  const catalog = named.map((_, i) => flow(`FLOW${i}`, `DSD_FLOW${i}`));
  const localStructures = named.map((id, i) => ({
    ...identity,
    id: `DSD_FLOW${i}`,
    dataStructureComponents: {
      dimensionList: {
        dimensions: [
          {
            id,
            ...(i === 2
              ? {}
              : { localRepresentation: { enumeration: 'Codelist=IMF:CL_BOP_INDICATOR(10.1.0)' } }),
          },
        ],
      },
    },
  }));
  const localLists = [list, { ...identity, id: 'CL_FLOW2_QUESTION' }].map((item) => ({
    ...item,
    codes,
  }));
  let active = 0,
    peak = 0;
  vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith('/dataflow')) return Response.json({ data: { dataflows: catalog } });
    if (url.pathname.includes('/datastructure/'))
      return Response.json({ data: { dataStructures: localStructures } });
    if (url.pathname.includes('/codelist/'))
      return Response.json({ data: { codelists: localLists } });
    const id = named[Number(url.pathname.split('FLOW')[1]?.split(',')[0])];
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return new Response(
      `<com:Annotation id="series_count"><com:AnnotationTitle>1</com:AnnotationTitle></com:Annotation><com:KeyValue id="${id}"><com:Value>6</com:Value></com:KeyValue>`,
    );
  });
  const result = await runToolContract(imfListDatabases, { ...args, limit: 1001 });
  expect(
    imfListDatabases.output
      .parse(result.structuredContent)
      .dataflows.map((row) => row.indicator_dimension),
  ).toEqual(named);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(4);
});

it('keeps each codelist that arrived and asks a repeat call only for the rest', async () => {
  const trade = { ...identity, id: 'CL_TRADE', version: '2.0.0' };
  const catalog = [flow('BOP'), flow('TRADE', 'DSD_TRADE')];
  const structures = [
    dataStructures[0],
    {
      ...identity,
      id: 'DSD_TRADE',
      dataStructureComponents: {
        dimensionList: {
          dimensions: [
            {
              id: 'INDICATOR',
              localRepresentation: { enumeration: 'Codelist=IMF:CL_TRADE(2.0.0)' },
            },
          ],
        },
      },
    },
  ];
  let down = true;
  vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0]) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith('/dataflow')) return Response.json({ data: { dataflows: catalog } });
    if (url.pathname.includes('/datastructure/')) {
      requests.push(url.pathname);
      return Response.json({ data: { dataStructures: structures } });
    }
    if (url.searchParams.has('detail'))
      return Response.json({ data: { codelists: [list, trade] } });
    if (url.pathname.includes('CL_TRADE')) {
      requests.push(url.pathname);
      return down
        ? new Response('unavailable', { status: 404 })
        : Response.json({ data: { codelists: [{ ...trade, codes }] } });
    }
    return route(input);
  });
  const ctx = createMockContext({ errors: imfListDatabases.errors });
  const search = () => imfListDatabases.handler(imfListDatabases.input.parse(args), ctx);
  expect(await search()).toMatchObject({ dataflows: [{ id: 'BOP', indicator_verified: true }] });
  const lists = requests.filter((path) => /\/codelist\/\*\/CL_/.test(path));
  expect(lists).toHaveLength(2);
  // An ID and version list is a cross product, and each extra version is a whole codelist.
  for (const path of lists) expect(path.split('/').at(-1)).not.toContain(',');

  requests.length = 0;
  down = false;
  await search();
  expect(requests.filter((path) => !path.includes('availableconstraint'))).toEqual([
    '/structure/codelist/*/CL_TRADE/2.0.0',
  ]);
});

it('treats blank indicator filters as unset and rejects nonstrings', () => {
  expect(
    imfListDatabases.input.parse({ indicator_filter: '   ' }).indicator_filter,
  ).toBeUndefined();
  expect(imfListDatabases.input.safeParse({ indicator_filter: 4 }).success).toBe(false);
});

it('propagates cancellation during candidate verification', async () => {
  const controller = new AbortController();
  const ctx = createMockContext({ errors: imfListDatabases.errors, signal: controller.signal });
  vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0]) => {
    if (String(input).includes('availableconstraint')) controller.abort();
    return route(input);
  });
  await expect(
    imfListDatabases.handler(imfListDatabases.input.parse(args), ctx),
  ).rejects.toBeDefined();
  expect(controller.signal.aborted).toBe(true);
});

it('bounds all metadata requests by the catalog deadline', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0]) => {
      if (String(input).includes('/datastructure/')) vi.advanceTimersByTime(46_000);
      return route(input);
    });
    const result = await runToolContract(imfListDatabases, { ...args, filter: 'BOP' });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'indicator_index_unavailable' } },
    });
    expect(requests.some((path) => path.includes('conceptscheme'))).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('reuses complete metadata and coverage, keeps pages stable and skips nonmatches', async () => {
  const ctx = createMockContext({ errors: imfListDatabases.errors });
  const search = (params: object) =>
    imfListDatabases.handler(imfListDatabases.input.parse(params), ctx);
  expect(await search(args)).toMatchObject({ total_count: 1 });
  const count = requests.length;
  expect(await search({ ...args, offset: 1 })).toMatchObject({ total_count: 1, dataflows: [] });
  expect(await search({ indicator_filter: 'no-match' })).toMatchObject({ total_count: 0 });
  expect(requests).toHaveLength(count);
});

it('joins definitions by code after availability and keeps definitions out of search', async () => {
  const page = { dataflow_id: 'BOP', dimension_id: 'INDICATOR', include_definitions: true };
  const r = await runToolContract(imfGetDatabase, {
    ...page,
    available_only: true,
    codelist_filter: 'Nonperforming',
    offset: 1,
    limit: 1,
  });
  expect(r.structuredContent).toMatchObject({
    dimensions: [
      {
        matched_count: 7,
        next_offset: 2,
        codelist: [{ id: '5', definition: 'Full definition\n*More* | details' }],
      },
    ],
  });
  expect(JSON.stringify(r.content)).toContain('*More* | details');
  for (const filter of ['Full definition', 'AB', 'FG']) {
    const miss = await runToolContract(imfGetDatabase, {
      ...page,
      available_only: true,
      codelist_filter: filter,
    });
    expect(miss.structuredContent).toMatchObject({ dimensions: [{ matched_count: 0 }] });
  }
  for (const id of ['SDA1', 'AFG']) {
    const hit = await runToolContract(imfGetDatabase, { ...page, codelist_filter: id });
    expect(hit.structuredContent).toMatchObject({ dimensions: [{ codelist: [{ id }] }] });
    expect(hit.structuredContent).not.toHaveProperty('dimensions.0.codelist.0.definition');
  }
  expect(
    imfGetDatabase.input.safeParse({ dataflow_id: 'BOP', include_definitions: true }).success,
  ).toBe(false);
});
