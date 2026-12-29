/**
 * @fileoverview Localized COUNTRY notes through DSD selection, recovery and staging.
 * @module tests/tools/imf-country-notes
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { imfQueryDataset } from '@/mcp-server/tools/definitions/imf-query-dataset.tool.js';
import { setCanvas } from '@/services/canvas/canvas-accessor.js';
import { initImfSdmxService } from '@/services/imf-sdmx/imf-sdmx-service.js';
import {
  answerJson,
  answerUnknownAttribute,
  stubUpstream,
  usage,
} from '../helpers/imf-upstream.js';

afterEach(() => {
  vi.unstubAllGlobals();
  setCanvas(undefined);
});

const usa = 'Chain-linked GDP.\nReference | 2017.';
const can = 'Canada 2012.';
const countries = ['USA', 'CAN', 'G163', ...Array.from({ length: 20 }, (_, i) => `C${i}`)];

async function query(mode: 'direct' | 'recover' | 'fail' | 'refuse' | 'off' | 'other') {
  initImfSdmxService(Object.create(null), Object.create(null), 'https://portal.example', 30000);
  const registerTable = vi.fn();
  setCanvas(
    Object.assign(Object.create(null), {
      acquire: async () => ({ canvasId: 'Country001', registerTable }),
    }),
  );
  const dataflow = { id: 'QNEA_2026_JAN_VINTAGE', agencyID: 'IMF.STA', version: '1.0.0' };
  const relationship = { dimensions: mode === 'other' ? ['COUNTRY', 'FREQUENCY'] : ['COUNTRY'] };
  const dimensions = ['COUNTRY', 'FREQUENCY'].map((id, position) => ({ id, position }));
  const codes = mode === 'direct' ? countries : ['USA', 'CAN'];
  const structure = (ids: string[]) => ({
    dimensions: {
      series: [
        { id: 'COUNTRY', values: ids.map((id) => ({ id })) },
        { id: 'FREQUENCY', values: [{ id: 'Q' }] },
      ],
      observation: [{ id: 'TIME_PERIOD', values: [{ value: '2025-Q4' }, { value: '2026-Q1' }] }],
    },
    attributes: { dimensionGroup: [{ id: 'METHODOLOGY_NOTES', relationship }] },
  });
  const received = stubUpstream({
    catalog: answerJson({ data: { dataflows: [dataflow] } }),
    structure: answerJson({
      data: {
        dataStructures: [
          {
            ...dataflow,
            id: `DSD_${dataflow.id}`,
            dataStructureComponents: {
              attributeList: {
                metadataAttributeUsages: [usage('METHODOLOGY_NOTES', relationship)],
              },
              dimensionList: { dimensions },
            },
          },
        ],
        codelists: [
          {
            id: 'CL_FREQUENCY',
            agencyID: 'IMF.STA',
            version: '1.0.0',
            codes: [{ id: 'Q', names: { en: 'Quarterly' } }],
          },
        ],
      },
    }),
    data: (url, nth, init) => {
      if (mode === 'refuse' && nth === 1) return answerUnknownAttribute(url, nth, init);
      return Response.json({
        data: {
          structures: [structure(codes)],
          dataSets: [
            {
              series: Object.fromEntries(
                codes.map((code, i) => [
                  `${i}:0`,
                  {
                    observations: { [code === 'C0' ? 1 : 0]: [i] },
                  },
                ]),
              ),
              dimensionGroupAttributes:
                mode === 'direct'
                  ? {
                      '0::': [[{ en: usa }]],
                      '1::': [[{ en: can }]],
                      '2::': [[{ fr: 'note' }]],
                      '3::': [[{ en: 'Outside range' }]],
                      '22::': [[{ en: 'Last' }]],
                    }
                  : { ':0:': [[{ en: 'Wrong relationship' }]] },
            },
          ],
        },
      });
    },
    probe: () =>
      mode === 'fail'
        ? new Response(null, { status: 503 })
        : Response.json({
            data: {
              structures: [structure(['CAN', 'USA'])],
              dataSets: [
                { dimensionGroupAttributes: { '0::': [[{ en: can }]], '1::': [[{ en: usa }]] } },
              ],
            },
          }),
  });
  const response = await runToolContract(imfQueryDataset, {
    dataflow_id: dataflow.id,
    key: mode === 'direct' ? '*.Q' : 'USA+CAN.Q',
    include_methodology_notes: mode !== 'off',
    end_period: '2025',
    last_n_observations: 1,
    output_mode: 'canvas',
  });
  const text = response.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n');
  expect(response.isError, text).toBeFalsy();
  return {
    result: imfQueryDataset.output.parse(response.structuredContent),
    text,
    received,
    registration: registerTable.mock.calls[0]!,
  };
}

it('keeps each selected country once, including those outside the preview', async () => {
  const { result, text, received, registration } = await query('direct');
  expect(received.probe).toHaveLength(0);
  expect(result.series_metadata).toHaveLength(20);
  expect(Object.keys(result.country_methodology_notes!)).toHaveLength(22);
  expect(result.country_methodology_notes).toMatchObject({
    USA: usa,
    CAN: can,
    G163: null,
    C19: 'Last',
  });
  expect(result.country_methodology_notes).not.toHaveProperty('C0');
  expect(text.split(JSON.stringify(usa))).toHaveLength(2);
  expect(text).toContain('"C19": "Last"');
  expect(text).not.toContain('Outside range');
  expect(JSON.stringify(registration)).not.toContain('Chain-linked');
  expect(registration[2].schema).not.toContainEqual(
    expect.objectContaining({ name: 'country_methodology_notes' }),
  );
});

it.each(['recover', 'fail', 'refuse', 'off', 'other'] as const)(
  'handles a + key (%s)',
  async (mode) => {
    const { result, text, received } = await query(mode);
    expect(result.observation_count).toBe(2);
    expect(received.data).toHaveLength(mode === 'refuse' ? 2 : 1);
    expect(received.probe).toHaveLength(mode === 'recover' || mode === 'fail' ? 1 : 0);
    if (mode === 'off' || mode === 'other') {
      expect(result).not.toHaveProperty('country_methodology_notes');
      expect(text).not.toContain('country_methodology_notes');
      expect(received.data[0]).not.toContain('METHODOLOGY_NOTES');
      return;
    }
    expect(received.data[0]).toContain('METHODOLOGY_NOTES');
    if (mode === 'recover') {
      expect(received.probe[0]).toContain('USA%2BCAN.*?attributes=series&measures=none');
      expect(result.country_methodology_notes).toEqual({ USA: usa, CAN: can });
      expect(text).toContain(JSON.stringify(usa));
      expect(text).toContain(can);
    } else {
      expect(result.country_methodology_notes).toEqual({ USA: null, CAN: null });
      if (mode === 'fail') {
        expect(result.unresolved_attributes).toMatchObject({
          concepts: ['country_methodology_notes'],
          series_count: 2,
        });
        expect(text).toContain(result.unresolved_attributes!.guidance);
      } else {
        expect(text).toContain('country_methodology_notes entries');
        expect(received.data[1]).not.toContain('attributes=');
      }
    }
  },
);
