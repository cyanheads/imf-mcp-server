/** @fileoverview Observation measures and attributes through imf_query_dataset and canvas registration. */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { imfQueryDataset } from '@/mcp-server/tools/definitions/imf-query-dataset.tool.js';
import { setCanvas } from '@/services/canvas/canvas-accessor.js';
import { initImfSdmxService } from '@/services/imf-sdmx/imf-sdmx-service.js';
import type { SdmxAttributeDef } from '@/services/imf-sdmx/types.js';
import { answerJson, stubUpstream } from '../helpers/imf-upstream.js';
import { fencedCodeBlock } from '../helpers/markdown-table.js';

beforeEach(() => {
  initImfSdmxService(Object.create(null), Object.create(null), 'https://portal.example', 30000);
});

afterEach(() => {
  vi.unstubAllGlobals();
  setCanvas(undefined);
});

const investment = 'AI_HUB_AI_INVESTMENT';
const unit = { id: 'UNIT', values: [{ id: 'USD' }, { id: 'PT' }] };
const scale = { id: 'UNIT_MULT', values: [{ id: '6' }, { id: '9' }] };

async function query(
  rows: (string | number | null)[][],
  observation: SdmxAttributeDef[],
  {
    id = 'ISORA_2018_DATA_PUB',
    agency = 'IMF.STA',
    measures = ['OBS_VALUE'],
    stage = false,
    last,
    series = [],
    attrs = [],
  }: {
    id?: string;
    agency?: string;
    measures?: string[];
    stage?: boolean;
    last?: number;
    series?: SdmxAttributeDef[];
    attrs?: (number | string)[];
  } = {},
) {
  const dimensions = [{ id: 'COUNTRY', position: 0 }];
  const calls = stubUpstream({
    catalog: answerJson({
      data: { dataflows: [{ id, agencyID: agency, version: '1.0.0', names: { en: id } }] },
    }),
    structure: answerJson({
      data: {
        dataStructures: [
          {
            id: `DSD_${id}`,
            agencyID: agency,
            version: '1.0.0',
            dataStructureComponents: { dimensionList: { dimensions } },
          },
        ],
      },
    }),
    data: (url) =>
      Response.json({
        data: {
          dataSets: [
            {
              series: {
                '0': {
                  attributes: attrs,
                  observations: Object.fromEntries(
                    Object.entries(rows).slice(-Number(url.searchParams.get('lastNObservations'))),
                  ),
                },
              },
            },
          ],
          structures: [
            {
              measures: { observation: measures.map((id) => ({ id })) },
              attributes: { series, observation },
              dimensions: {
                series: [{ id: 'COUNTRY', values: [{ id: 'USA' }] }],
                observation: [
                  { id: 'TIME_PERIOD', values: rows.map((_, i) => ({ value: String(2012 + i) })) },
                ],
              },
            },
          ],
        },
      }),
  });
  const registerTable = vi.fn();
  if (stage)
    setCanvas(
      Object.assign(Object.create(null), {
        acquire: async () => ({ canvasId: 'Observe001', registerTable }),
      }),
    );
  const response = await runToolContract(imfQueryDataset, {
    dataflow_id: id,
    key: 'USA',
    output_mode: stage ? 'canvas' : 'auto',
    last_n_observations: last,
  });
  const text = response.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n');
  expect(response.isError, text).toBeFalsy();
  const result = imfQueryDataset.output.parse(response.structuredContent);
  return { result, text, calls, registration: registerTable.mock.calls[0] };
}

it('keeps numeric scientific answers, status-only observations and blank padding distinct', async () => {
  const { result, text } = await query(
    [
      ['-.2e+3', null],
      [null, 'T'],
      ['', 'n.a.'],
    ],
    [{ id: 'STATUS' }],
  );
  expect(result.observations).toEqual([
    { series_key: 'USA', time_period: '2012', value: -200, status: null },
    { series_key: 'USA', time_period: '2013', value: null, status: 'T' },
  ]);
  expect(text).toContain('2012 | -200');
  expect(text).toContain('2013 | — | T');
});

it.each(['ISORA_2016_DATA_PUB', 'ISORA_2018_DATA_PUB'])(
  'retains whole answers in %s',
  async (id) => {
    const answers = ['30-Sep', '0x10', '1e', '1e999', ' Yes | no\n\n `maybe` '];
    const { result, text } = await query(
      answers.map((answer) => [answer]),
      [],
      { id },
    );
    expect(result.observations).toMatchObject(
      answers.map((text_value) => ({ value: null, text_value })),
    );
    expect(JSON.parse(fencedCodeBlock(text).lines.join('\n'))).toEqual(result);
  },
);

it('reads status and reference period after every measure and counts a later measure toward N', async () => {
  const measures = [
    'DEFINITION',
    'CONSOLIDATION_BASIS',
    'INTRAGROUP_ADJUSTMENTS',
    'ACCOUNTING_STANDARDS',
  ];
  const { result, text, calls } = await query(
    [
      ['[<=90 days]', 'DL', 'one\ntwo', 'IAS 39', 0, '2010A'],
      [null, 'DL', null, null, null, null],
    ],
    [{ id: 'OBS_STATUS', values: [{ id: 'B' }] }, { id: 'REFERENCE_PERIOD' }],
    { measures, last: 2 },
  );
  expect(calls.data).toHaveLength(1);
  expect(result.observations).toMatchObject([
    {
      value: null,
      text_value: '[<=90 days]',
      additional_measures: {
        CONSOLIDATION_BASIS: 'DL',
        INTRAGROUP_ADJUSTMENTS: 'one\ntwo',
        ACCOUNTING_STANDARDS: 'IAS 39',
      },
      status: 'B',
      reference_period: '2010A',
    },
    { value: null, additional_measures: { CONSOLIDATION_BASIS: 'DL' }, status: null },
  ]);
  expect(JSON.parse(fencedCodeBlock(text).lines.join('\n'))).toEqual(result);
});

it('re-fetches behind true padding and stages answers first appearing past the preview', async () => {
  const rows = [
    ...Array.from({ length: 100 }, () => ['1', null]),
    ['30-Sep\nend', 'DL'],
    [null, null],
  ];
  const { result, registration, calls } = await query(rows, [], {
    stage: true,
    last: 101,
    measures: ['ANSWER', 'BASIS'],
  });
  expect(calls.data).toHaveLength(2);
  expect(result.observations).toHaveLength(100);
  expect(result.observation_count).toBe(101);
  expect(registration?.[1][100]).toMatchObject({
    value: null,
    text_value: '30-Sep\nend',
    additional_measures: '{"BASIS":"DL"}',
  });
  expect(registration?.[2].schema).toContainEqual({ name: 'text_value', type: 'VARCHAR' });
  expect(registration?.[2].schema).toContainEqual({ name: 'additional_measures', type: 'VARCHAR' });
});

it('normalizes IMF investment millions once across the wire and SQL', async () => {
  const { result, text, registration } = await query(
    [
      ['6711', 0, 0],
      ['1.000001e0', 0, 0],
      [null, 0, 0, 'C'],
    ],
    [unit, scale, { id: 'STATUS' }],
    { id: investment, stage: true },
  );
  expect(result.series_attributes).toMatchObject({ unit: 'USD', scale: '6' });
  expect(result.observations).toMatchObject([
    { value: 6711000000 },
    { value: 1000001 },
    { value: null, status: 'C' },
  ]);
  expect(text).toContain('USD | published in units of 10^6');
  expect(text).toContain('6711000000');
  expect(registration?.[1]).toMatchObject([
    { value: 6711000000, unit: 'USD', scale: '6' },
    { value: 1000001, unit: 'USD', scale: '6' },
    { value: null, unit: 'USD', scale: '6' },
  ]);
});

it.each([
  ['SDG', 'IMF.STA'],
  [investment, 'OTHER'],
])('retains base values for %s under %s', async (id, agency) => {
  const { result } = await query(
    [['1259761374.84', '6', 'USD']],
    [{ id: 'SCALE' }, { id: 'UNIT_MEASURE' }],
    { id, agency, series: [{ id: 'UNIT' }], attrs: ['CUR_LCU'] },
  );
  expect(result.series_attributes).toMatchObject({ unit: 'CUR_LCU', scale: '6' });
  expect(result.observations).toMatchObject([{ value: 1259761374.84 }]);
});

it.each([
  {
    cells: [
      [1, 0, 0],
      [2, 1, 0],
      [3, 0, 0],
    ],
    expected: { unit: null, scale: '6' },
  },
  {
    cells: [
      [1, 0, 0],
      [2, 0, 1],
      [3, 0, 1],
    ],
    expected: { unit: 'USD', scale: null },
  },
  {
    cells: [
      [1, 0, null],
      [2, null, 1],
    ],
    expected: { unit: 'USD', scale: '9' },
  },
])('uses independent observation consensus for $cells', async ({ cells, expected }) => {
  const { result } = await query(cells, [unit, scale]);
  expect(result.series_attributes).toMatchObject(expected);
});
