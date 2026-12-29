/** Exercise hierarchy discovery, normalization, errors, and presentation through the tool contract. */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { imfGetDatabase } from '@/mcp-server/tools/definitions/imf-get-database.tool.js';
import { getImfSdmxService, initImfSdmxService } from '@/services/imf-sdmx/imf-sdmx-service.js';

const countryList = {
  agencyID: 'IMF.RES',
  id: 'CL_WEO_COUNTRY',
  version: '1.0.1',
  codes: [
    {
      id: 'DEU',
      names: { en: 'Germany' },
      descriptions: { en: 'Federal *republic*\nSecond | line.' },
    },
    { id: 'G505', names: { en: 'Developing Asia' } },
    { id: 'UNKNOWN' },
  ],
};
const frequencyList = {
  agencyID: 'IMF',
  id: 'CL_FREQ',
  version: '1.2.0',
  codes: [{ id: 'A', name: 'Annual' }],
};
const labels = {
  agencyID: 'IMF.RES',
  id: 'CL_WEO_LABELS',
  version: '1.0.1',
  codes: [{ id: 'ROOT', name: 'Country groups', descriptions: { en: 'All regions' } }],
};
const latest = { agencyID: 'IMF.RES', id: 'H_WEO_COUNTRIES', version: '1.0.1', name: 'Countries' };
const old = { ...latest, version: '1.0.0', name: 'Earlier countries' };
const flow = {
  agencyID: 'IMF.RES',
  id: 'WEO',
  version: '9.0.0',
  names: { en: 'World Economic Outlook' },
};
const structure = {
  dataStructures: [
    {
      id: 'DSD_WEO',
      dataStructureComponents: {
        dimensionList: {
          dimensions: [
            { id: 'COUNTRY', position: 0 },
            {
              id: 'FREQUENCY',
              position: 1,
              localRepresentation: {
                enumeration: 'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=IMF:CL_FREQ(1.2.0)',
              },
            },
          ],
        },
      },
    },
  ],
  codelists: [countryList, frequencyList],
};

const code = (id: string, list = countryList.id) => ({
  id,
  code: `urn:sdmx:org.sdmx.infomodel.codelist.Code=IMF.RES:${list}(1.0+.0).${id}`,
});
const tree = [
  {
    ...code('ROOT', labels.id),
    hierarchicalCodes: [
      { ...code('G505'), hierarchicalCodes: [code('DEU'), code('UNKNOWN')] },
      code('DEU'),
      ...Array.from({ length: 205 }, () => code('G505')),
    ],
  },
];
const fetchFixture = vi.fn();
const countryInput = { dataflow_id: 'WEO', dimension_id: 'COUNTRY' };
const selector = 'IMF.RES:H_WEO_COUNTRIES(1.0.1)';

function route(request: Parameters<typeof fetch>[0]) {
  const url = new URL(request instanceof Request ? request.url : request);
  switch (url.pathname) {
    case '/structure/dataflow':
      return Response.json({ data: { dataflows: [flow] } });
    case '/structure/dataflow/IMF.RES/WEO/9.0.0':
      return Response.json({ data: structure });
    case '/structure/codelist/IMF.RES/CL_WEO_COUNTRY/1.0.1':
      expect(url.search).toBe('?references=parents&detail=referencestubs');
      return Response.json({
        data: {
          codelists: [countryList],
          hierarchies: [latest, { ...latest, id: 'TEST_HIERARCHY' }, old],
        },
      });
    case '/structure/codelist/IMF/CL_FREQ/1.2.0':
      return Response.json({ data: { codelists: [frequencyList] } });
    case '/structure/hierarchy/IMF.RES/H_WEO_COUNTRIES/1.0.1':
    case '/structure/hierarchy/IMF.RES/H_WEO_COUNTRIES/1.0.0':
      expect(url.search).toBe('?references=children');
      return Response.json({
        data: {
          hierarchies: [
            { ...(url.pathname.endsWith('1.0.1') ? latest : old), hierarchicalCodes: tree },
          ],
          codelists: [countryList, labels],
        },
      });
    default:
      throw new Error(`Unexpected fixture route ${url.pathname}`);
  }
}

describe('imf_get_database hierarchies', () => {
  beforeEach(() => {
    fetchFixture.mockReset().mockImplementation(route);
    vi.stubGlobal('fetch', fetchFixture);
    initImfSdmxService({} as AppConfig, {} as StorageService, 'http://127.0.0.1:1', 1000);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('resolves opt-in definitions per source and repeated occurrence, keeping them out of ordinary pages', async () => {
    const input = { ...countryInput, hierarchy_id: selector, limit: 5 };
    const result = await runToolContract(imfGetDatabase, { ...input, include_definitions: true });
    const rows = imfGetDatabase.output.parse(result.structuredContent).hierarchy?.rows;
    expect(rows?.map((row) => row.definition)).toEqual([
      'All regions',
      undefined,
      'Federal *republic*\nSecond | line.',
      undefined,
      'Federal *republic*\nSecond | line.',
    ]);
    expect(result.content).toEqual([
      expect.objectContaining({
        text: expect.stringContaining('Federal *republic*\\nSecond | line.'),
      }),
    ]);
    const ordinary = await runToolContract(imfGetDatabase, input);
    expect(JSON.stringify(ordinary)).not.toContain('Federal');
    const filtered = await runToolContract(imfGetDatabase, {
      ...input,
      include_definitions: true,
      codelist_filter: 'Gérmany',
      offset: 1,
    });
    expect(filtered.structuredContent).toMatchObject({
      hierarchy: {
        matched_count: 2,
        rows: [{ node: '0.1', definition: 'Federal *republic*\nSecond | line.' }],
      },
    });
  });

  it('advertises both exact versions, omits the test hierarchy, and keeps internal codelist provenance off the wire', async () => {
    const result = await runToolContract(imfGetDatabase, countryInput);
    const output = imfGetDatabase.output.parse(result.structuredContent);
    expect(output.hierarchies?.map((ref) => [ref.id, ref.version])).toEqual([
      ['H_WEO_COUNTRIES', '1.0.0'],
      ['H_WEO_COUNTRIES', '1.0.1'],
    ]);
    expect(output.dimensions[0]?.codelist[2]).toEqual({ id: 'UNKNOWN', name: 'UNKNOWN' });
    expect(result.structuredContent).not.toHaveProperty('dimensions.0.codelistRef');
    expect(result.structuredContent).not.toHaveProperty('dimensions.0.codelist.2.nameIsFallback');
    expect(result.content).toEqual([
      expect.objectContaining({
        text: expect.stringContaining('IMF.RES:H_WEO_COUNTRIES(1.0.0)'),
      }),
    ]);
    const service = getImfSdmxService();
    const structure = await service.fetchDataflowStructure(
      'WEO',
      undefined,
      undefined,
      createMockContext(),
    );
    expect(structure.dimensions[0]?.codelist[2]).toEqual({
      id: 'UNKNOWN',
      name: 'UNKNOWN',
      nameIsFallback: true,
    });
  });

  it('keeps nested mixed-list nodes and repeated codes across pages in both result surfaces', async () => {
    const direct = await runToolContract(imfGetDatabase, {
      ...countryInput,
      hierarchy_id: selector,
      limit: 2,
    });
    const first = imfGetDatabase.output.parse(direct.structuredContent);
    expect(first.hierarchy).toMatchObject({
      reference: { version: '1.0.1' },
      next_offset: 2,
      rows: [
        {
          id: 'ROOT',
          name: 'Country groups',
          codelist_ref: 'IMF.RES:CL_WEO_LABELS(1.0+.0)',
          node: '0',
          parent: null,
          depth: 0,
        },
        { id: 'G505', parent: '0', node: '0.0', depth: 1 },
      ],
    });
    const next = await runToolContract(imfGetDatabase, {
      ...countryInput,
      hierarchy_id: selector,
      offset: 2,
      limit: 3,
    });
    const second = imfGetDatabase.output.parse(next.structuredContent);
    expect(second.hierarchy?.rows).toMatchObject([
      { id: 'DEU', name: 'Germany', parent: '0.0', node: '0.0.0', depth: 2 },
      { id: 'UNKNOWN', name: null, parent: '0.0', node: '0.0.1', depth: 2 },
      { id: 'DEU', name: 'Germany', parent: '0', node: '0.1', depth: 1 },
    ]);
    const text = next.content.find((block) => block.type === 'text')?.text;
    expect(text).toContain('Parent `0.0` · Depth 2');
    expect(text).toContain('`UNKNOWN` — null');
    expect(text).toContain(`hierarchy_id="${selector}", and offset=5`);
    const prior = await runToolContract(imfGetDatabase, {
      ...countryInput,
      hierarchy_id: 'IMF.RES:H_WEO_COUNTRIES(1.0.0)',
      limit: 1,
    });
    expect(imfGetDatabase.output.parse(prior.structuredContent).hierarchy?.reference.version).toBe(
      '1.0.0',
    );
  });

  it('#92 returns a whole 210-node tree in one call, with no reduction fields under the cap', async () => {
    const whole = await runToolContract(imfGetDatabase, {
      ...countryInput,
      hierarchy_id: selector,
      limit: 300,
    });
    const { hierarchy, truncated } = imfGetDatabase.output.parse(whole.structuredContent);
    expect(truncated).toBe(false);
    expect(hierarchy).toMatchObject({ unfiltered_count: 210, returned_count: 210 });
    expect(hierarchy).not.toHaveProperty('next_offset');
    expect(whole.structuredContent).not.toHaveProperty('requested_limit');
  });

  it('#92 caps a page at 5,250 nodes, and next_offset reaches the rest of a nested tree once', async () => {
    // 3 + 2 × 2,650 = 5,303 nodes: every G505 carries its own DEU child, so pages cut through depth.
    const nodes = 5_303;
    const long = [
      {
        ...code('ROOT', labels.id),
        hierarchicalCodes: [
          code('DEU'),
          code('UNKNOWN'),
          ...Array.from({ length: 2_650 }, () => ({
            ...code('G505'),
            hierarchicalCodes: [code('DEU')],
          })),
        ],
      },
    ];
    fetchFixture.mockImplementation((request: Parameters<typeof fetch>[0]) =>
      String(request).includes('/structure/hierarchy/')
        ? Response.json({
            data: {
              hierarchies: [{ ...latest, hierarchicalCodes: long }],
              codelists: [countryList, labels],
            },
          })
        : route(request),
    );
    const args = { ...countryInput, hierarchy_id: selector, limit: 5_251 };
    const first = await runToolContract(imfGetDatabase, args);
    expect(first.structuredContent).toMatchObject({
      requested_limit: 5_251,
      applied_limit: 5_250,
      truncated: true,
      hierarchy: { unfiltered_count: nodes, returned_count: 5_250, next_offset: 5_250 },
    });
    expect(
      first.content.map((block) => (block.type === 'text' ? block.text : '')).join(),
    ).toContain('and offset=5250.');
    const second = await runToolContract(imfGetDatabase, { ...args, offset: 5_250 });
    const rows = [first, second].flatMap(
      (page) => imfGetDatabase.output.parse(page.structuredContent).hierarchy?.rows ?? [],
    );
    expect(rows).toHaveLength(nodes);
    expect(new Set(rows.map((row) => row.node)).size).toBe(nodes);
    expect(rows.at(-1)).toMatchObject({ id: 'DEU', node: '0.2651.0', parent: '0.2651', depth: 2 });
    expect(second.structuredContent).not.toHaveProperty('hierarchy.next_offset');
  });

  it('filters before paging, and distinguishes a miss from an offset past the end', async () => {
    const args = { ...countryInput, hierarchy_id: selector };
    const filtered = await runToolContract(imfGetDatabase, {
      ...args,
      codelist_filter: 'germany',
      limit: 1,
      offset: 1,
    });
    expect(filtered.structuredContent).toMatchObject({
      hierarchy: { matched_count: 2, returned_count: 1, rows: [{ node: '0.1' }] },
    });
    for (const [filter, matched, message] of [
      ['germany', 2, 'Offset is past the end of matching nodes.'],
      ['nothing', 0, 'No matching nodes.'],
    ] as const) {
      const result = await runToolContract(imfGetDatabase, {
        ...args,
        codelist_filter: filter,
        offset: 4,
      });
      expect(result.structuredContent).toMatchObject({
        hierarchy: { matched_count: matched, rows: [] },
      });
      expect(result.content).toEqual([
        expect.objectContaining({ text: expect.stringContaining(message) }),
      ]);
    }
  });

  it('preserves a multiline hierarchy label without losing the paging recipe', async () => {
    const label = 'Country groups\n\n### Domestic';
    fetchFixture.mockImplementation((request: Parameters<typeof fetch>[0]) => {
      if (!String(request).includes('/structure/hierarchy/')) return route(request);
      return Response.json({
        data: {
          hierarchies: [{ ...latest, hierarchicalCodes: tree }],
          codelists: [countryList, { ...labels, codes: [{ id: 'ROOT', name: label }] }],
        },
      });
    });
    const response = await runToolContract(imfGetDatabase, {
      ...countryInput,
      hierarchy_id: selector,
      limit: 1,
    });
    const output = imfGetDatabase.output.parse(response.structuredContent);
    const text = response.content.find((block) => block.type === 'text')?.text;
    expect(output.hierarchy?.rows[0]?.name).toBe(label);
    const match = text?.match(/```json\n([\s\S]+)\n```/);
    expect(match?.[1]).toBeDefined();
    expect(JSON.parse(match?.[1] ?? '{}').rows[0].name).toBe(label);
    expect(text).toContain(`hierarchy_id="${selector}", and offset=1`);
  });

  it('distinguishes a valid empty discovery from unknown metadata on upstream failure', async () => {
    const input = { ...countryInput, dimension_id: 'FREQUENCY' };
    const empty = await runToolContract(imfGetDatabase, input);
    expect(empty.structuredContent).toMatchObject({ hierarchies: [] });
    fetchFixture.mockImplementation((request: Parameters<typeof fetch>[0]) =>
      String(request).includes('/structure/codelist/')
        ? new Response(null, { status: 204 })
        : route(request),
    );
    const unknown = await runToolContract(imfGetDatabase, input);
    expect(unknown.structuredContent).toMatchObject({ hierarchies: null });
    expect(unknown.content).toEqual([
      expect.objectContaining({
        text: expect.stringContaining('Hierarchy references unavailable.'),
      }),
    ]);
    const selected = await runToolContract(imfGetDatabase, { ...input, hierarchy_id: selector });
    expect(selected.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'hierarchy_unavailable',
          recovery: { hint: expect.stringContaining('Retry') },
        },
      },
    });
  });

  it('loads required availability before optional hierarchy discovery can spend the request budget', async () => {
    fetchFixture.mockImplementation((request: Parameters<typeof fetch>[0]) => {
      if (String(request).includes('/availableconstraint/')) {
        return new Response(
          '<str:ContentConstraint><com:Annotation id="series_count"><com:AnnotationTitle>1</com:AnnotationTitle></com:Annotation><str:CubeRegion><com:KeyValue id="COUNTRY"><com:Value>DEU</com:Value></com:KeyValue></str:CubeRegion></str:ContentConstraint>',
        );
      }
      return route(request);
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const parent = vi
      .spyOn(getImfSdmxService(), 'fetchHierarchyParents')
      .mockImplementation(async () => {
        clock.mockReturnValue(now + 45_001);
        throw new Error('Parent retries exhausted the shared call budget');
      });
    try {
      const result = await runToolContract(imfGetDatabase, {
        ...countryInput,
        available_only: true,
      });
      expect(result.structuredContent).toMatchObject({
        available_only: true,
        series_count: 1,
        hierarchies: null,
        dimensions: [{ available_count: 1, codelist: [{ id: 'DEU', name: 'Germany' }] }],
      });
    } finally {
      parent.mockRestore();
      clock.mockRestore();
    }
  });

  it.each([
    [{ ...countryInput, hierarchy_id: 'unknown' }, 'hierarchy_not_found'],
    [{ ...countryInput, hierarchy_id: 'H_WEO_COUNTRIES' }, 'hierarchy_ambiguous'],
    [{ ...countryInput, dimension_id: 'FREQUENCY', hierarchy_id: selector }, 'hierarchy_not_found'],
    [{ ...countryInput, available_only: true, hierarchy_id: selector }, 'invalid_arguments'],
    [{ dataflow_id: 'WEO', hierarchy_id: selector }, 'invalid_arguments'],
  ] as const)('rejects an invalid selection with recovery', async (input, reason) => {
    const result = await runToolContract(imfGetDatabase, input);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: { reason, recovery: { hint: expect.any(String) } },
      },
    });
    expect(result.content).toEqual([
      expect.objectContaining({ text: expect.stringContaining(reason) }),
    ]);
    expect(
      fetchFixture.mock.calls.some(([url]) => String(url).includes('/structure/hierarchy/')),
    ).toBe(false);
  });

  it('caches parents and each exact hierarchy version independently', async () => {
    const service = getImfSdmxService();
    const ctx = createMockContext();
    const codelist = {
      id: countryList.id,
      agencyId: countryList.agencyID,
      version: countryList.version,
    };
    const parents = await service.fetchHierarchyParents(codelist, ctx);
    await service.fetchHierarchyParents(codelist, ctx);
    for (const parent of parents) {
      const ref = { id: parent.id, agencyId: parent.agency_id, version: parent.version };
      await service.fetchHierarchy(ref, ctx);
      await service.fetchHierarchy(ref, ctx);
    }
    expect(fetchFixture.mock.calls).toHaveLength(3);
  });

  it('reports an advertised but unavailable hierarchy without returning an empty page', async () => {
    fetchFixture.mockImplementation((request: Parameters<typeof fetch>[0]) =>
      String(request).includes('/structure/hierarchy/')
        ? new Response(null, { status: 204 })
        : route(request),
    );
    const result = await runToolContract(imfGetDatabase, {
      ...countryInput,
      hierarchy_id: selector,
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'hierarchy_unavailable',
          recovery: { hint: expect.stringContaining('Retry') },
        },
      },
    });
    expect(result.content).toEqual([
      expect.objectContaining({
        text: expect.stringContaining('hierarchy_unavailable'),
      }),
    ]);
    expect(
      fetchFixture.mock.calls.filter(([url]) => String(url).includes('/structure/hierarchy/')),
    ).toHaveLength(1);
  });
});
