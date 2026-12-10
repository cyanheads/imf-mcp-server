/**
 * @fileoverview WEO edition and per-series metadata on the query tool's delivery surfaces.
 * @module tests/tools/imf-weo-metadata
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, expect, it, vi } from 'vitest';
import { imfQueryDataset } from '@/mcp-server/tools/definitions/imf-query-dataset.tool.js';
import { getCanvas } from '@/services/canvas/canvas-accessor.js';
import { getImfSdmxService } from '@/services/imf-sdmx/imf-sdmx-service.js';

vi.mock('@/services/imf-sdmx/imf-sdmx-service.js', () => ({ getImfSdmxService: vi.fn() }));
vi.mock('@/services/canvas/canvas-accessor.js', () => ({ getCanvas: vi.fn() }));

const input = { dataflow_id: 'WEO', key: 'EGY+ARG.PCPIPCH.A' };
const series = {
  unit: 'Percent',
  scale: null,
  decimals: 2,
  latest_actual_annual_data: 'FY2025/26',
  base_year: 'FY2018/19',
  country_update_date: '9/24/2026',
};
const edition = '2026-10-13T02:00:00Z';
const notes = 'Egypt | CPI\nReference series.';
const registerTable = vi.fn();
const fetchData = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getImfSdmxService).mockReturnValue(
    Object.assign(Object.create(null), {
      findDataflow: async () => ({
        id: 'WEO',
        name: 'World Economic Outlook',
        agencyId: 'IMF.RES',
        version: '9.0.0',
      }),
      fetchDataflowStructure: async () => ({
        dimensions: ['COUNTRY', 'INDICATOR', 'FREQUENCY'].map((id, position) => ({
          id,
          position,
          codelist: [],
        })),
        keyFormat: 'COUNTRY.INDICATOR.FREQUENCY',
      }),
      fetchData,
    }),
  );
  fetchData.mockImplementation(async (...args: unknown[]) => ({
    publicationDate: edition,
    seriesAttributes: series,
    seriesAttributesByKey: {
      'EGY.PCPIPCH.A': { ...series, ...(args[9] ? { methodology_notes: notes } : {}) },
    },
    observations: ['EGY', 'ARG'].map((country) => ({
      series_key: `${country}.PCPIPCH.A`,
      time_period: '2025',
      value: 10,
      status: null,
    })),
  }));
  vi.mocked(getCanvas).mockReturnValue(
    Object.assign(Object.create(null), {
      acquire: async () => ({ canvasId: 'WEOcanvas1', registerTable }),
    }),
  );
});

it.each([false, true])(
  'preserves each series and the publication date on both surfaces and the staged table (notes %s)',
  async (includeNotes) => {
    const response = await runToolContract(imfQueryDataset, {
      ...input,
      output_mode: 'canvas',
      ...(includeNotes ? { include_methodology_notes: true } : {}),
    });
    expect(response.isError).toBeFalsy();
    const unavailable = {
      latest_actual_annual_data: null,
      base_year: null,
      country_update_date: null,
    };
    const primary = { ...series, ...(includeNotes ? { methodology_notes: notes } : {}) };
    expect(response.structuredContent).toMatchObject({
      publication_date: edition,
      series_attributes: primary,
      series_metadata: [
        primary,
        { ...unavailable, ...(includeNotes ? { methodology_notes: null } : {}) },
      ],
    });
    const text = response.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    for (const value of [edition, 'FY2025/26', 'FY2018/19', '9/24/2026'])
      expect(text).toContain(value);
    const [, rows, options] = registerTable.mock.calls[0]!;
    expect(rows).toMatchObject([
      { ...primary, publication_date: edition },
      { ...unavailable, publication_date: edition },
    ]);
    expect(options.schema.map((column: { name: string }) => column.name)).toEqual(
      expect.arrayContaining([
        'publication_date',
        'latest_actual_annual_data',
        'country_update_date',
        'base_year',
      ]),
    );
    if (includeNotes) {
      expect(text).toContain('Reference series.');
      expect(options.schema).toContainEqual({ name: 'methodology_notes', type: 'VARCHAR' });
    } else {
      expect(rows[0]).not.toHaveProperty('methodology_notes');
      expect(options.schema.map((column: { name: string }) => column.name)).not.toContain(
        'methodology_notes',
      );
      expect(text).not.toContain('Reference series.');
    }
  },
);
