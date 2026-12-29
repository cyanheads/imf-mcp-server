/**
 * @fileoverview Release metadata of every dataflow, and WEO's per-series metadata, on the
 * query tool's delivery surfaces and the staged table.
 * @module tests/tools/imf-weo-metadata
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { imfQueryDataset } from '@/mcp-server/tools/definitions/imf-query-dataset.tool.js';
import { getCanvas } from '@/services/canvas/canvas-accessor.js';
import { getImfSdmxService } from '@/services/imf-sdmx/imf-sdmx-service.js';
import { fencedCodeBlock } from '../helpers/markdown-table.js';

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
const updated = '2026-10-14T09:30:00.5Z';
const datasetNote = 'Dataset | note\nwith a “quoted” second line.';
const notes = 'Egypt | CPI\nReference series.';
const registerTable = vi.fn();
const fetchData = vi.fn();
const findDataflow = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getImfSdmxService).mockReturnValue(
    Object.assign(Object.create(null), {
      findDataflow,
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
  findDataflow.mockResolvedValue({
    id: 'WEO',
    name: 'World Economic Outlook',
    agencyId: 'IMF.RES',
    version: '9.0.0',
  });
  fetchData.mockImplementation(async (...args: unknown[]) => ({
    publicationDate: edition,
    updateDate: updated,
    ...(args[9] ? { datasetMethodologyNotes: null } : {}),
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
      update_date: updated,
      series_attributes: primary,
      series_metadata: [
        primary,
        { ...unavailable, ...(includeNotes ? { methodology_notes: null } : {}) },
      ],
    });
    const text = response.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    // WEO attaches its notes to each series, so the dataset has none to return.
    if (includeNotes) {
      expect(response.structuredContent).toHaveProperty('dataset_methodology_notes', null);
    } else {
      expect(response.structuredContent).not.toHaveProperty('dataset_methodology_notes');
    }
    expect(text).toContain(`**Publication date:** ${edition} | **Update date:** ${updated}`);
    for (const value of ['FY2025/26', 'FY2018/19', '9/24/2026']) expect(text).toContain(value);
    const [, rows, options] = registerTable.mock.calls[0]!;
    expect(rows).toMatchObject([
      { ...primary, publication_date: edition, update_date: updated },
      { ...unavailable, publication_date: edition, update_date: updated },
    ]);
    expect(options.schema.slice(10)).toEqual(
      [
        'publication_date',
        'update_date',
        'latest_actual_annual_data',
        'base_year',
        'country_update_date',
        ...(includeNotes ? ['methodology_notes'] : []),
      ].map((name) => ({ name, type: 'VARCHAR' })),
    );
    if (includeNotes) {
      expect(text).toContain('Reference series.');
    } else {
      expect(rows[0]).not.toHaveProperty('methodology_notes');
      expect(text).not.toContain('Reference series.');
    }
  },
);

it('stages sparse WEO fields from the full selection, including fields first published after the preview', async () => {
  const keys = Array.from({ length: 21 }, (_, index) => `C${index}.GGXWDG_NGDP.A`);
  const coverage = { general_government_coverage: 'Central Government', accounting_basis: 'Cash' };
  fetchData.mockResolvedValue({
    publicationDate: edition,
    updateDate: updated,
    seriesAttributes: series,
    seriesAttributesByKey: {
      'C0.GGXWDG_NGDP.A': { ...series, ...coverage },
      'C20.GGXWDG_NGDP.A': { ...series, projection_basis: 'Final projection.' },
    },
    observations: keys.map((series_key) => ({
      series_key,
      time_period: '2025',
      value: 10,
      status: null,
    })),
  });
  const response = await runToolContract(imfQueryDataset, {
    dataflow_id: 'WEO',
    key: '*.GGXWDG_NGDP.A',
    include_methodology_notes: true,
    output_mode: 'canvas',
  });
  const result = imfQueryDataset.output.parse(response.structuredContent);
  expect(result.series_attributes).toMatchObject(coverage);
  expect(result.series_metadata).toHaveLength(20);
  expect(result.series_metadata?.[0]).toMatchObject(coverage);
  expect(result.series_metadata?.[1]).not.toHaveProperty('general_government_coverage');
  const text = response.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n');
  expect(text).toContain('"accounting_basis": "Cash"');
  expect(text).toContain('"general_government_coverage": "Central Government"');
  expect(text).toContain('projection_basis');
  const [, rows, options] = registerTable.mock.calls[0]!;
  expect(options.schema).toContainEqual({ name: 'projection_basis', type: 'VARCHAR' });
  expect(rows[0]).toMatchObject({ ...coverage, projection_basis: null });
  expect(rows[20]).toMatchObject({
    general_government_coverage: null,
    accounting_basis: null,
    projection_basis: 'Final projection.',
  });
});

it('discloses a sparse WEO field left unknown by a failed probe', async () => {
  fetchData.mockResolvedValue({
    publicationDate: edition,
    updateDate: updated,
    seriesAttributes: series,
    seriesAttributesByKey: {
      'EGY.PCPIPCH.A': { ...series, general_government_coverage: 'Central Government' },
    },
    observations: ['EGY', 'ARG'].map((country) => ({
      series_key: `${country}.PCPIPCH.A`,
      time_period: '2025',
      value: 10,
      status: null,
    })),
    unresolvedAttributes: { concepts: ['general_government_coverage'] },
  });
  const response = await runToolContract(imfQueryDataset, input);
  const result = imfQueryDataset.output.parse(response.structuredContent);
  expect(result.unresolved_attributes).toMatchObject({
    concepts: ['general_government_coverage'],
    series_count: 1,
  });
  const text = response.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n');
  expect(text).toContain(result.unresolved_attributes!.guidance);
  // An inflation series has no fiscal coverage, so a wider key is no promise that one exists.
  expect(result.unresolved_attributes!.guidance).toContain('where the IMF publishes them');
  expect(result.unresolved_attributes!.guidance).not.toContain('the portal reports');
});

it('keeps the WEO series metadata of an edition whose dates are unknown', async () => {
  fetchData.mockResolvedValue({
    publicationDate: null,
    updateDate: null,
    seriesAttributes: series,
    seriesAttributesByKey: { 'EGY.PCPIPCH.A': series },
    observations: [{ series_key: 'EGY.PCPIPCH.A', time_period: '2025', value: 10, status: null }],
  });

  const response = await runToolContract(imfQueryDataset, { ...input, key: 'EGY.PCPIPCH.A' });

  expect(response.structuredContent).toMatchObject({
    publication_date: null,
    update_date: null,
    series_attributes: series,
  });
  const [block] = response.content;
  const text = block?.type === 'text' ? block.text : '';
  expect(text).toContain('**Publication date:** — | **Update date:** —');
  expect(text).toContain('**WEO series metadata**');
});

describe('a dataflow outside the WEO family', () => {
  const attributes = { unit: 'PT', scale: '0', decimals: 1 };

  beforeEach(() => {
    findDataflow.mockResolvedValue({
      id: 'COFER',
      name: 'COFER',
      agencyId: 'IMF.STA',
      version: '7.0.1',
    });
    fetchData.mockImplementation(async (...args: unknown[]) => ({
      publicationDate: edition,
      updateDate: null,
      ...(args[9] ? { datasetMethodologyNotes: datasetNote } : {}),
      seriesAttributes: attributes,
      seriesAttributesByKey: { 'EGY.PCPIPCH.A': attributes, 'ARG.PCPIPCH.A': attributes },
      observations: ['EGY', 'ARG'].map((country) => ({
        series_key: `${country}.PCPIPCH.A`,
        time_period: '2025',
        value: 10,
        status: null,
      })),
    }));
  });

  it.each([false, true])(
    'stages both dates as text columns and nothing of WEO’s or the note’s (notes %s)',
    async (includeNotes) => {
      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'COFER',
        key: 'EGY+ARG.PCPIPCH.A',
        output_mode: 'canvas',
        include_methodology_notes: includeNotes,
      });

      const structured = response.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        staged: true,
        publication_date: edition,
        update_date: null,
        series_attributes: attributes,
        series_metadata: [
          { series_key: 'EGY.PCPIPCH.A', ...attributes },
          { series_key: 'ARG.PCPIPCH.A', ...attributes },
        ],
      });
      expect(structured.series_attributes).toEqual(attributes);

      const [, rows, options] = registerTable.mock.calls[0]!;
      expect(options.schema).toEqual([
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
      ]);
      expect(rows[1]).toEqual({
        dataflow_id: 'COFER',
        series_key: 'ARG.PCPIPCH.A',
        time_period: '2025',
        value: 10,
        status: null,
        unit: 'PT',
        scale: '0',
        decimals: 1,
        series_reference_period: null,
        reference_period: null,
        publication_date: edition,
        update_date: null,
      });

      const [block] = response.content;
      const text = block?.type === 'text' ? block.text : '';
      expect(text).not.toContain('WEO series metadata');
      if (includeNotes) {
        expect(structured.dataset_methodology_notes).toBe(datasetNote);
        expect(JSON.parse(fencedCodeBlock(text).lines.join('\n'))).toEqual({
          dataset_methodology_notes: datasetNote,
        });
      } else {
        expect(structured).not.toHaveProperty('dataset_methodology_notes');
        expect(text).not.toContain('methodology');
      }
    },
  );
});
