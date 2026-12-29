/**
 * @fileoverview Tests for the imf_query_dataset tool — inline, canvas spillover,
 * period-range filtering, series attributes across both output channels, and
 * error paths. The period cases assert the periods a
 * caller gets back rather than the shape of any internal comparison, since the
 * defect they guard (#21) was a correct-looking comparison applied to the wrong
 * representation. The attribute cases (#3, #15, #18) work the same way: they read
 * the rendered Series cells and the per-series entries a caller receives, because
 * a line that is simply missing satisfies "the sentinel is not printed" without
 * carrying anything across.
 * @module tests/tools/imf-query-dataset.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { CanvasRegistry, DataCanvas, DuckdbProvider } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { captureMcpError, contractError, recoveryHint } from '../helpers/errors.js';
import {
  answerCofer,
  answerJson,
  answerUnknownAttribute,
  COFER_CATALOG,
  COFER_KEY,
  COFER_NOTE,
  COFER_RELEASE,
  COFER_STRUCTURE,
  coferStructure,
  stubUpstream,
  type UpstreamAnswer,
} from '../helpers/imf-upstream.js';
import { fencedCodeBlock, rowCells, unescapeMarkdown } from '../helpers/markdown-table.js';

vi.mock('@/services/imf-sdmx/imf-sdmx-service.js', () => ({
  getImfSdmxService: vi.fn(),
}));

vi.mock('@/services/canvas/canvas-accessor.js', () => ({
  getCanvas: vi.fn(),
}));

import { imfQueryDataset } from '@/mcp-server/tools/definitions/imf-query-dataset.tool.js';
import { getCanvas } from '@/services/canvas/canvas-accessor.js';
import { getImfSdmxService } from '@/services/imf-sdmx/imf-sdmx-service.js';
import { constraintTimeRange, sortByPeriod } from '@/services/imf-sdmx/time-period.js';

const MOCK_DATAFLOW = {
  id: 'WEO',
  agencyId: 'IMF.RES',
  version: '9.0.0',
  name: 'World Economic Outlook',
};

const MOCK_STRUCTURE = {
  dataflowId: 'WEO',
  agencyId: 'IMF.RES',
  version: '9.0.0',
  name: 'World Economic Outlook',
  keyFormat: 'COUNTRY.INDICATOR.FREQUENCY',
  dimensions: [
    { id: 'COUNTRY', name: 'Country', position: 0, codelist: [] },
    { id: 'INDICATOR', name: 'Indicator', position: 1, codelist: [] },
    { id: 'FREQUENCY', name: 'Frequency', position: 2, codelist: [] },
  ],
};

const MOCK_OBSERVATIONS = [
  { series_key: 'USA.NGDP_RPCH.A', time_period: '2020', value: 3.5, status: null },
  { series_key: 'USA.NGDP_RPCH.A', time_period: '2021', value: 5.1, status: 'E' },
  { series_key: 'USA.NGDP_RPCH.A', time_period: '2022', value: 2.8, status: null },
];

const MOCK_SERIES_ATTRS = { unit: 'Percent', scale: null, decimals: 3 };

/** The slice of a JSON Schema node the description assertions walk. */
interface JsonSchemaNode {
  description?: string;
  items?: JsonSchemaNode;
  properties?: Record<string, JsonSchemaNode>;
}

/**
 * A canvas id to accumulate into, in the shape `CanvasIdSchema` advertises —
 * 10 characters from `[A-Za-z0-9_-]`. `canvas_id` is validated as an argument,
 * so a badly-shaped literal never reaches the handler.
 */
const EXISTING_CANVAS_ID = 'cvExisting';

const MOCK_QUERY_RESULT = {
  dataflowId: 'WEO',
  key: 'USA.NGDP_RPCH.A',
  observations: MOCK_OBSERVATIONS,
  seriesAttributes: MOCK_SERIES_ATTRS,
  seriesAttributesByKey: { 'USA.NGDP_RPCH.A': MOCK_SERIES_ATTRS },
};

/**
 * Two series whose attributes differ on every axis a per-series lookup has to
 * keep apart: an aggregate scaled by 10^9 with a coded unit, against one with the
 * `"0"` no-scale sentinel and no unit at all. A fixture where both share a scale
 * cannot tell a per-series lookup from a global one, and one where both carry a
 * unit cannot tell the rendered `—` from a value.
 */
const NGDPD_ATTRS = { unit: 'US Dollar', scale: '9', decimals: 3 };
const NGDP_RPCH_ATTRS = { unit: null, scale: '0', decimals: 3 };

const TWO_SERIES_RESULT = {
  dataflowId: 'WEO',
  key: 'USA.NGDP_RPCH+NGDPD.A',
  observations: [
    { series_key: 'USA.NGDPD.A', time_period: '2020', value: 21_375_275_000_000, status: null },
    { series_key: 'USA.NGDP_RPCH.A', time_period: '2020', value: -2.081277, status: null },
    { series_key: 'USA.NGDPD.A', time_period: '2021', value: 23_725_650_000_000, status: null },
    { series_key: 'USA.NGDP_RPCH.A', time_period: '2021', value: 6.151865, status: null },
  ],
  // Decoded last, so a last-write-wins global would report scale "0" for both.
  seriesAttributes: NGDPD_ATTRS,
  seriesAttributesByKey: {
    'USA.NGDPD.A': NGDPD_ATTRS,
    'USA.NGDP_RPCH.A': NGDP_RPCH_ATTRS,
  },
};

type FormattedResult = Parameters<NonNullable<typeof imfQueryDataset.format>>[0];

/** The text channel of a result, whose release dates are null unless the case gives them. */
const formatResult = (
  result: Omit<FormattedResult, 'publication_date' | 'update_date'> & Partial<FormattedResult>,
) => imfQueryDataset.format!({ publication_date: null, update_date: null, ...result });

/**
 * The controlled error ImfSdmxService throws when the dataflow catalog fetch fails
 * (#24). Carries the reason and hint, and nothing about the upstream endpoint.
 */
const dataflowListUnavailable = () =>
  new McpError(
    JsonRpcErrorCode.ServiceUnavailable,
    'IMF dataflow catalog is unavailable — the upstream SDMX structure endpoint did not return a usable response.',
    {
      reason: 'dataflow_list_unavailable',
      recovery: {
        hint: 'Retry in a few moments. The IMF SDMX 3.0 portal is intermittently unavailable.',
      },
    },
  );

describe('imfQueryDataset', () => {
  let mockSvc: {
    findDataflow: ReturnType<typeof vi.fn>;
    fetchDataflowStructure: ReturnType<typeof vi.fn>;
    fetchData: ReturnType<typeof vi.fn>;
    fetchAvailabilityConstraint: ReturnType<typeof vi.fn>;
    describeDataflowMiss: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockSvc = {
      describeDataflowMiss: vi
        .fn()
        .mockImplementation((dataflowId: string) =>
          Promise.resolve({ message: `Dataflow '${dataflowId}' not found` }),
        ),
      // Resolves whichever id was asked for, in the catalog's upper-case spelling —
      // the tool carries the catalog's id, not its input, into every later call.
      findDataflow: vi
        .fn()
        .mockImplementation((dataflowId: string) =>
          Promise.resolve({ ...MOCK_DATAFLOW, id: dataflowId.trim().toUpperCase() }),
        ),
      fetchDataflowStructure: vi.fn().mockResolvedValue(MOCK_STRUCTURE),
      fetchData: vi.fn().mockResolvedValue(MOCK_QUERY_RESULT),
      // Default: availability unavailable (degrade gracefully)
      fetchAvailabilityConstraint: vi.fn().mockResolvedValue(null),
    };
    (getImfSdmxService as ReturnType<typeof vi.fn>).mockReturnValue({
      ...mockSvc,
      // Every data result states its release dates; a case that leaves them out publishes none.
      fetchData: async (...args: unknown[]) => ({
        publicationDate: null,
        updateDate: null,
        ...(await (mockSvc.fetchData as Mock<(...args: unknown[]) => Promise<object>>)(...args)),
      }),
    });
    // Default: no canvas
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
  });

  it('returns inline observations when canvas is disabled', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
    });
    const result = await imfQueryDataset.handler(input, ctx);

    expect(result.dataflow_id).toBe('WEO');
    expect(result.key).toBe('USA.NGDP_RPCH.A');
    expect(result.truncated).toBe(false);
    expect(result.observations).toHaveLength(3);
    expect(result.observations[0]).toEqual({
      series_key: 'USA.NGDP_RPCH.A',
      time_period: '2020',
      value: 3.5,
      status: null,
    });
    expect(result.series_attributes.unit).toBe('Percent');
    expect(result.observation_count).toBe(3);
    expect(result.canvas_id).toBeUndefined();
    expect(result.source).toBe(
      'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    );
  });

  it('#50 leaves an under-budget result whole and unguided when DataCanvas is disabled', async () => {
    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
    });
    const structured = result.structuredContent as Record<string, unknown>;
    const text = (result.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n');

    expect(structured).toMatchObject({ staged: false, truncated: false, observation_count: 3 });
    expect(structured.observations).toEqual(MOCK_OBSERVATIONS);
    expect(structured).not.toHaveProperty('retrieval_guidance');
    expect(structured).not.toHaveProperty('canvas_id');
    expect(text).toContain('**Truncated:** false');
    expect(text).not.toContain('\n> ');
  });

  it('passes start_period and end_period to service', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      start_period: '2020',
      end_period: '2022',
    });
    await imfQueryDataset.handler(input, ctx);

    expect(mockSvc.fetchData).toHaveBeenCalledWith(
      'IMF.RES',
      'WEO',
      '9.0.0',
      'USA.NGDP_RPCH.A',
      '2020',
      '2022',
      expect.anything(),
      expect.anything(),
      undefined,
      false,
      MOCK_STRUCTURE,
      false,
    );
  });

  it('throws ctx.fail("dataflow_not_found") when dataflow does not exist', async () => {
    mockSvc.findDataflow.mockResolvedValue(undefined);
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'NONE', key: 'X.Y.Z' });

    await expect(imfQueryDataset.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'dataflow_not_found' },
    });
  });

  it('throws ctx.fail("key_dimension_mismatch") when key has wrong segment count', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    // WEO has 3 dimensions; key has only 2 segments
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'USA.NGDP_RPCH' });

    await expect(imfQueryDataset.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'key_dimension_mismatch' },
    });
  });

  it('throws ctx.fail("no_data") when observations are empty', async () => {
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: [] });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'ZZZ.NGDP_RPCH.A' });

    await expect(imfQueryDataset.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_data' },
    });
  });

  it('#45 preserves the data fetch McpError code, reason, and cause', async () => {
    const cause = new Error('socket timed out');
    const dataError = new McpError(
      JsonRpcErrorCode.Timeout,
      'IMF data request timed out',
      {
        reason: 'upstream_timeout',
        retryable: true,
        recovery: { hint: 'Retry the data request.' },
      },
      { cause },
    );
    mockSvc.fetchData.mockRejectedValue(dataError);
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'USA.NGDP_RPCH.A' });

    const error = await captureMcpError(() => imfQueryDataset.handler(input, ctx));
    expect(error).toBe(dataError);
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({ reason: 'upstream_timeout', retryable: true });
    expect(error.cause).toBe(cause);
  });

  it('#45 preserves the data fetch McpError contract in both MCP result channels', async () => {
    mockSvc.fetchData.mockRejectedValue(
      new McpError(JsonRpcErrorCode.Timeout, 'IMF data request timed out', {
        reason: 'upstream_timeout',
        retryable: true,
        recovery: { hint: 'Retry the data request.' },
      }),
    );

    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
    });
    const error = (
      result.structuredContent as {
        error: { code: number; message: string; data: Record<string, unknown> };
      }
    ).error;
    const text = (result.content as Array<{ text?: string }>)
      .map((block) => block.text ?? '')
      .join('\n');

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message: 'IMF data request timed out',
      data: { reason: 'upstream_timeout', retryable: true },
    });
    expect((error.data.recovery as { hint: string }).hint).toBe('Retry the data request.');
    expect(text).toContain('IMF data request timed out');
    expect(text).toContain('Retry the data request.');
  });

  it('stages an over-budget automatic result with a preview of its first rows', async () => {
    const observations = Array.from({ length: 1_500 }, (_, index) => ({
      series_key: 'USA.NGDP_RPCH.A',
      time_period: `PERIOD_WITH_A_LONG_LABEL_${String(index).padStart(4, '0')}`,
      value: index + 0.123456,
      status: null,
    }));
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations });
    const registerTable = vi.fn().mockResolvedValue({
      tableName: 'ignored-by-explicit-registration',
      rowCount: observations.length,
      columns: [],
    });
    const mockInstance = { canvasId: 'canvas-abc', registerTable };
    const mockCanvasSvc = { acquire: vi.fn().mockResolvedValue(mockInstance) };
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue(mockCanvasSvc);

    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'USA.NGDP_RPCH.A' });
    const result = await imfQueryDataset.handler(input, ctx);

    expect(result.truncated).toBe(true);
    expect(result.canvas_id).toBe('canvas-abc');
    expect(result.table_name).toMatch(/^imf_[0-9a-f]{8}$/);
    expect(result.observation_count).toBe(observations.length);
    expect(result.observations.length).toBeLessThan(observations.length);
    expect(registerTable).toHaveBeenCalledTimes(2);
    expect(result.source).toBe(
      'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    );
  });

  it('returns an under-budget automatic result inline without acquiring a canvas', async () => {
    const mockInstance = { canvasId: 'canvas-xyz', registerTable: vi.fn() };
    const mockCanvasSvc = { acquire: vi.fn().mockResolvedValue(mockInstance) };
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue(mockCanvasSvc);

    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'USA.NGDP_RPCH.A' });
    const result = await imfQueryDataset.handler(input, ctx);

    expect(result.truncated).toBe(false);
    expect(result.canvas_id).toBeUndefined();
    expect(result.observations).toHaveLength(3);
    expect(mockCanvasSvc.acquire).not.toHaveBeenCalled();
  });

  it('#39 explicitly stages an under-budget result on a fresh canvas without calling it truncated', async () => {
    const registerTable = vi.fn().mockResolvedValue({
      tableName: 'imf_fresh',
      rowCount: MOCK_OBSERVATIONS.length,
      columns: [],
    });
    const acquire = vi.fn().mockResolvedValue({ canvasId: 'canvas-fresh', registerTable });
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({ acquire });

    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      output_mode: 'canvas',
    });
    const structured = result.structuredContent as Record<string, unknown>;

    expect(acquire).toHaveBeenCalledWith(undefined, expect.anything());
    expect(registerTable).toHaveBeenCalledTimes(2);
    expect(structured).toMatchObject({
      staged: true,
      truncated: false,
      canvas_id: 'canvas-fresh',
      observation_count: 3,
    });
    expect(structured.table_name).toMatch(/^imf_[0-9a-f]{8}$/);
    expect(structured.observations).toHaveLength(3);
  });

  it('#39 explicitly stages into an existing canvas, while canvas_id alone keeps auto behavior', async () => {
    const registerTable = vi.fn().mockResolvedValue({
      tableName: 'imf_existing',
      rowCount: MOCK_OBSERVATIONS.length,
      columns: [],
    });
    const acquire = vi.fn().mockResolvedValue({ canvasId: EXISTING_CANVAS_ID, registerTable });
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({ acquire });

    const staged = await imfQueryDataset.handler(
      imfQueryDataset.input.parse({
        dataflow_id: 'WEO',
        key: 'USA.NGDP_RPCH.A',
        canvas_id: EXISTING_CANVAS_ID,
        output_mode: 'canvas',
      }),
      createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors }),
    );
    const automatic = await imfQueryDataset.handler(
      imfQueryDataset.input.parse({
        dataflow_id: 'WEO',
        key: 'USA.NGDP_RPCH.A',
        canvas_id: EXISTING_CANVAS_ID,
      }),
      createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors }),
    );

    expect(acquire).toHaveBeenCalledWith(EXISTING_CANVAS_ID, expect.anything());
    expect(staged).toMatchObject({ staged: true, truncated: false });
    expect(automatic).toMatchObject({ staged: false, truncated: false });
  });

  it('#39 returns canvas_unavailable recovery for explicit staging when DataCanvas is disabled', async () => {
    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      output_mode: 'canvas',
    });
    const error = (
      result.structuredContent as { error: { code: number; data: Record<string, unknown> } }
    ).error;

    expect(error.code).toBe(JsonRpcErrorCode.ConfigurationError);
    expect(error.data).toMatchObject({ reason: 'canvas_unavailable' });
    expect((error.data.recovery as { hint: string }).hint).toContain('CANVAS_PROVIDER_TYPE=duckdb');
  });

  it('#39 keeps no_data semantics for an empty explicit staging request', async () => {
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: [] });
    const registerTable = vi.fn();
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
      acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-empty', registerTable }),
    });

    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      output_mode: 'canvas',
    });
    const error = (result.structuredContent as { error: { data: Record<string, unknown> } }).error;

    expect(error.data).toMatchObject({ reason: 'no_data' });
    expect(registerTable).not.toHaveBeenCalled();
  });

  it('#41 puts describe-before-query guidance in both result channels and composes period caveats', async () => {
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      observations: [
        ...MOCK_OBSERVATIONS,
        { series_key: 'USA.NGDP_RPCH.A', time_period: '2023-X07', value: 1, status: null },
      ],
    });
    const registerTable = vi.fn().mockResolvedValue({
      tableName: 'imf_guidance',
      rowCount: 4,
      columns: [],
    });
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
      acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-guidance', registerTable }),
    });

    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      end_period: '2023',
      output_mode: 'canvas',
    });
    const structured = result.structuredContent as {
      notice: string;
      retrieval_guidance: string;
    };
    const text = (result.content as Array<{ text?: string }>)
      .map((block) => block.text ?? '')
      .join('\n');

    for (const channel of [`${structured.retrieval_guidance} ${structured.notice}`, text]) {
      expect(channel).toContain('imf_dataframe_describe');
      expect(channel).toContain('imf_dataframe_query');
      expect(channel.indexOf('imf_dataframe_describe')).toBeLessThan(
        channel.indexOf('imf_dataframe_query'),
      );
      expect(channel).toContain('2023-X07');
      expect(channel).toContain('unfiltered');
    }
  });

  it('#48 keeps an under-budget automatic result inline instead of staging on a row-size proxy', async () => {
    const observations = Array.from({ length: 350 }, (_, index) => ({
      series_key: 'USA.NGDP_RPCH.A',
      time_period: `P${String(index).padStart(4, '0')}`,
      value: index + 0.123456,
      status: null,
    }));
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations });
    const acquire = vi.fn().mockResolvedValue({ canvasId: 'canvas-proxy' });
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({ acquire });

    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
    });
    const structured = result.structuredContent as { staged: boolean };

    expect(JSON.stringify(result).length).toBeLessThanOrEqual(100_000);
    expect(structured.staged).toBe(false);
    expect(acquire).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // #50: without DataCanvas, the response budget still holds
  // -------------------------------------------------------------------------

  /** The envelope `serializedResultChars` measures: both result channels together. */
  const envelopeChars = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    JSON.stringify({ structuredContent: result.structuredContent, content: result.content }).length;

  interface InlineResult {
    notice?: string;
    observation_count: number;
    observations: Array<{ series_key: string; time_period: string }>;
    retrieval_guidance: string;
    series_metadata?: Array<{ series_key: string }>;
    staged: boolean;
    truncated: boolean;
  }

  it('#77 returns all time-ordered observations across series without a canvas', async () => {
    const series = ['USA.NGDP_RPCH.A', 'GBR.NGDP_RPCH.A', 'DEU.NGDP_RPCH.A'];
    // Interleaved in time order, as the service returns them, then one label the
    // range filter cannot read, so the period notice rides the measured envelope.
    const observations = Array.from({ length: 1_800 }, (_, period) =>
      series.map((series_key, s) => ({
        series_key,
        time_period: `${1850 + Math.floor(period / 12)}-M${String((period % 12) + 1).padStart(2, '0')}`,
        value: period + s / 10 + 0.123456,
        status: period % 7 === 0 ? 'E' : null,
      })),
    )
      .flat()
      .concat({ series_key: series[0]!, time_period: '2000-X07', value: 1, status: null });
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      key: 'USA+GBR+DEU.NGDP_RPCH.A',
      observations,
      seriesAttributesByKey: Object.fromEntries(series.map((key) => [key, NGDP_RPCH_ATTRS])),
    });

    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA+GBR+DEU.NGDP_RPCH.A',
      end_period: '2100',
    });
    const structured = result.structuredContent as InlineResult;
    const text = (result.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n');
    const shown = structured.observations;

    expect(structured).toMatchObject({
      staged: false,
      truncated: false,
      observation_count: observations.length,
    });
    expect(structured).not.toHaveProperty('canvas_id');
    expect(structured).not.toHaveProperty('table_name');
    expect(structured).not.toHaveProperty('retrieval_guidance');
    expect(shown).toEqual(observations);
    expect(structured.series_metadata?.map((entry) => entry.series_key)).toEqual(series);
    expect(text).toContain('**Staged:** false | **Truncated:** false');
    expect(text).toContain('2000-X07');
    expect(structured.notice).toContain('2000-X07');
    expect(text).toContain(structured.notice);
  });

  it('#63 composes the dropped-member and period-label notices into one notice', async () => {
    const series = ['USA.NGDP_RPCH.A', 'GBR.NGDP_RPCH.A', 'DEU.NGDP_RPCH.A'];
    const observations = Array.from({ length: 1_800 }, (_, period) =>
      series.map((series_key, s) => ({
        series_key,
        time_period: `${1850 + Math.floor(period / 12)}-M${String((period % 12) + 1).padStart(2, '0')}`,
        value: period + s / 10 + 0.123456,
        status: null,
      })),
    )
      .flat()
      .concat({ series_key: series[0]!, time_period: '2000-X07', value: 1, status: null });
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      observations,
      seriesAttributesByKey: Object.fromEntries(series.map((key) => [key, NGDP_RPCH_ATTRS])),
    });

    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA++GBR+DEU+.NGDP_RPCH+NGDP_RPCH.A+',
      end_period: '2100',
    });
    const structured = result.structuredContent as InlineResult & { key: string };
    const text = (result.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n');

    expect(mockSvc.fetchData.mock.calls.map((call) => call[3])).toEqual([
      'USA+GBR+DEU.NGDP_RPCH.A',
    ]);
    expect(structured.key).toBe('USA+GBR+DEU.NGDP_RPCH.A');
    expect(structured.truncated).toBe(false);
    // Both texts in the one notice slot, on both channels.
    expect(structured.notice).toContain('2000-X07');
    expect(structured.notice).toContain('position 1 (COUNTRY)');
    expect(structured.notice).toContain('position 2 (INDICATOR)');
    expect(structured.notice).toContain('position 3 (FREQUENCY)');
    expect(text).toContain(structured.notice);
  });

  it('#77 delivers every series when its inventory exceeds the old budget without a canvas', async () => {
    const series = Array.from(
      { length: 1_200 },
      (_, index) => `C${String(index).padStart(4, '0')}.${'LONG_INDICATOR_'.repeat(8)}.A`,
    );
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      observations: series.map((series_key, index) => ({
        series_key,
        time_period: '2023',
        value: index,
        status: null,
      })),
      seriesAttributesByKey: Object.fromEntries(series.map((key) => [key, NGDPD_ATTRS])),
    });

    const result = await runToolContract(imfQueryDataset, { dataflow_id: 'WEO', key: '*.NGDPD.A' });
    const structured = result.structuredContent as InlineResult;
    expect(structured).toMatchObject({ staged: false, truncated: false, observation_count: 1_200 });
    expect(structured.series_metadata?.map((entry) => entry.series_key)).toEqual(series);
    expect([...cellsByKey(textOf(result)).keys()]).toEqual(series);
    expect(structured).not.toHaveProperty('retrieval_guidance');
    expect(imfQueryDataset.errors?.map(({ reason }) => reason)).not.toContain('response_too_large');
  });

  it('#77 preserves a 120,000-character observation value on both surfaces', async () => {
    const status = 'X'.repeat(120_000);
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      observations: [{ ...MOCK_OBSERVATIONS[0], status }],
    });
    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
    });
    expect(result.structuredContent).toMatchObject({
      observations: [{ status }],
      observation_count: 1,
      staged: false,
      truncated: false,
    });
    expect(textOf(result)).toContain(status);
  });

  it('#80 labels only selected series and preserves unknown and reused codes by dimension', async () => {
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dimensions: [
        {
          ...MOCK_STRUCTURE.dimensions[0],
          codelist: [
            { id: 'USA', name: 'United States' },
            { id: 'GBR', name: 'United Kingdom' },
          ],
        },
        {
          ...MOCK_STRUCTURE.dimensions[1],
          codelist: [
            { id: 'USA', name: 'Separate indicator' },
            { id: 'ND', name: 'ND', nameIsFallback: true },
          ],
        },
        MOCK_STRUCTURE.dimensions[2],
      ],
    });
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      observations: [
        { ...MOCK_OBSERVATIONS[0], series_key: 'GBR.USA.A', time_period: '2014' },
        { ...MOCK_OBSERVATIONS[1], series_key: 'USA.USA.A' },
        { ...MOCK_OBSERVATIONS[2], series_key: 'USA.ND.A' },
      ],
    });
    const response = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: '*.*.A',
      start_period: '2020',
    });
    expect(response.structuredContent).toMatchObject({
      code_labels: [
        { dimension: 'COUNTRY', code: 'USA', name: 'United States' },
        { dimension: 'INDICATOR', code: 'USA', name: 'Separate indicator' },
        { dimension: 'INDICATOR', code: 'ND', name: null },
        { dimension: 'FREQUENCY', code: 'A', name: null },
      ],
    });
    const text = textOf(response);
    expect(text).toContain('| COUNTRY | USA | United States |');
    expect(text).toContain('| INDICATOR | USA | Separate indicator |');
    expect(text).toContain('| INDICATOR | ND | — |');
    expect(text).not.toContain('United Kingdom');
    expect(mockSvc.fetchDataflowStructure).toHaveBeenCalledOnce();
    expect(mockSvc.fetchData).toHaveBeenCalledOnce();
  });

  it('formats inline observations as markdown table', () => {
    const output = {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      observations: MOCK_OBSERVATIONS,
      series_attributes: MOCK_SERIES_ATTRS,
      observation_count: 3,
      staged: false,
      truncated: false,
      source: 'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    };
    const blocks = formatResult({ ...output, code_labels: [] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('WEO');
    expect(text).toContain('USA.NGDP_RPCH.A');
    expect(text).toContain('2020');
    expect(text).toContain('3.5');
    expect(text).toContain('Percent');
    expect(text).toContain('Source: International Monetary Fund');
    expect(text).toContain('World Economic Outlook');
    expect(text).toContain('https://data.imf.org/');
  });

  it('renders each observation as one table row carrying its status', () => {
    const output = {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      observations: MOCK_OBSERVATIONS,
      series_attributes: MOCK_SERIES_ATTRS,
      observation_count: 3,
      staged: false,
      truncated: false,
      source: 'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    };
    const lines = (formatResult({ ...output, code_labels: [] })[0] as { text: string }).text.split(
      '\n',
    );

    expect(lines).toContain('| USA.NGDP_RPCH.A | 2020 | 3.5 | — |');
    expect(lines).toContain('| USA.NGDP_RPCH.A | 2021 | 5.1 | E |');
  });

  it('escapes a status that would split, restyle, or break its table row', () => {
    const statuses = ['a|b', '`', '/temporarily removed 148118', 'end\\|'];
    const output = {
      dataflow_id: 'FAS',
      key: 'USA.X.A',
      observations: statuses.map((status, i) => ({
        series_key: 'USA.X.A',
        time_period: `${2020 + i}`,
        value: null,
        status,
      })),
      series_attributes: { unit: null, scale: null, decimals: null },
      observation_count: statuses.length,
      staged: false,
      truncated: false,
      source: 'Source: International Monetary Fund, FAS, https://data.imf.org/',
    };
    const rows = (formatResult({ ...output, code_labels: [] })[0] as { text: string }).text
      .split('\n')
      .filter((line) => line.startsWith('| USA.X.A |'));

    expect(rows).toHaveLength(statuses.length);
    rows.forEach((row, i) => {
      const cells = rowCells(row);
      // An unescaped | adds a cell; the row keeps exactly its four.
      expect.soft(cells).toHaveLength(4);
      // A backtick left bare can open a code span across the rest of the row.
      expect.soft(cells[3]).not.toMatch(/(^|[^\\])`/);
      // Stripping the escapes gives back the status as published, line breaks aside.
      expect.soft(cells[3]?.replace(/\\(.)/g, '$1')).toBe(statuses[i]!.replace(/\n/g, ' '));
    });
  });

  it('preserves literal line breaks that do not fit a Markdown table cell', async () => {
    const status = 'first line\nsecond line';
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      observations: [{ ...MOCK_OBSERVATIONS[0], status }],
    });
    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
    });
    const { lines, closed } = fencedCodeBlock(textOf(result));
    expect(closed).toBe(true);
    expect(JSON.parse(lines.join('\n'))).toEqual(result.structuredContent);
  });

  it('keeps a | in any upstream-sourced cell inside that cell, in both tables', () => {
    const output = {
      dataflow_id: 'FAS',
      key: 'A|B.X.A+C.X.A',
      observations: [
        { series_key: 'A|B.X.A', time_period: '2020|S1', value: 1, status: null },
        { series_key: 'C.X.A', time_period: '2020', value: 2, status: null },
      ],
      series_attributes: { unit: 'USD|EUR', scale: '9|x', decimals: 2 },
      series_metadata: [
        { series_key: 'A|B.X.A', unit: 'USD|EUR', scale: '9|x', decimals: 2 },
        { series_key: 'C.X.A', unit: null, scale: null, decimals: null },
      ],
      observation_count: 2,
      staged: false,
      truncated: false,
      source: 'Source: International Monetary Fund, FAS, https://data.imf.org/',
    };
    const rows = (formatResult({ ...output, code_labels: [] })[0] as { text: string }).text
      .split('\n')
      .filter(
        (line) =>
          line.startsWith('| ') &&
          !line.startsWith('| Series Key |') &&
          !line.startsWith('| Unit |'),
      );

    // Each row keeps exactly its four cells, and unescaping gives back the upstream text.
    expect(rows.map((row) => rowCells(row).map((cell) => cell.replace(/\\(.)/g, '$1')))).toEqual([
      ['USD|EUR', 'published in units of 10^9|x', '2', 'A|B.X.A'],
      ['—', '—', '—', 'C.X.A'],
      ['A|B.X.A', '2020|S1', '1', '—'],
      ['C.X.A', '2020', '2', '—'],
    ]);
  });

  /**
   * Attribute cells a reader sees on the Series line, split out of the rendered
   * text. Asserting on the cells rather than on substrings is what separates "the
   * sentinel is not printed as a bare 0" (#3's actual goal) from "the line is
   * missing" — the second passes for free by dropping the attributes entirely,
   * which is the defect #18 reported.
   */
  const seriesLineCells = (text: string): string[] => {
    const line = text.split('\n').find((l) => l.startsWith('**Series:**'));
    if (!line) return [];
    return line
      .replace('**Series:**', '')
      .split('|')
      .map((cell) => cell.trim());
  };

  it('#3 never renders the "0" scale sentinel as a bare value', () => {
    const output = {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      observations: MOCK_OBSERVATIONS,
      series_attributes: { unit: null, scale: '0', decimals: 0 },
      observation_count: 3,
      staged: false,
      truncated: false,
      source: 'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    };
    const cells = seriesLineCells(
      (formatResult({ ...output, code_labels: [] })[0] as { text: string }).text,
    );

    // A reader must never meet a lone "0" standing in for the absent scale.
    expect(cells).not.toContain('0');
    // It is named instead of dropped, so the attribute still crosses the channel.
    expect(cells).toContain('published in units');
  });

  it('#18 carries decimals into content[] even when scale is the "0" sentinel', () => {
    const output = {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      observations: MOCK_OBSERVATIONS,
      series_attributes: { unit: null, scale: '0', decimals: 0 },
      observation_count: 3,
      staged: false,
      truncated: false,
      source: 'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    };
    const cells = seriesLineCells(
      (formatResult({ ...output, code_labels: [] })[0] as { text: string }).text,
    );

    // Gating the whole line on a meaningful scale is what dropped decimals.
    expect(cells).toContain('0 decimals');
  });

  it('#3 shows unit and decimals with scale "0" named, not printed raw', () => {
    const output = {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      observations: MOCK_OBSERVATIONS,
      series_attributes: { unit: 'Percent', scale: '0', decimals: 2 },
      observation_count: 3,
      staged: false,
      truncated: false,
      source: 'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    };
    const cells = seriesLineCells(
      (formatResult({ ...output, code_labels: [] })[0] as { text: string }).text,
    );

    expect(cells).toContain('Percent');
    expect(cells).toContain('2 decimals');
    expect(cells).not.toContain('0');
  });

  it('#51 renders a non-zero scale as the power of ten the series is published in', () => {
    const output = {
      dataflow_id: 'WEO',
      key: 'USA.NGDPD.A',
      observations: MOCK_OBSERVATIONS,
      series_attributes: { unit: 'US Dollar', scale: '9', decimals: 3 },
      observation_count: 3,
      staged: false,
      truncated: false,
      source: 'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    };
    const text = (formatResult({ ...output, code_labels: [] })[0] as { text: string }).text;
    const cells = seriesLineCells(text);

    expect(cells).toEqual(['US Dollar', 'published in units of 10^9', '3 decimals']);
    // Values are already in base units; the header says so beside the scale.
    expect(text.split('\n')).toContain(
      '| Series Key | Time Period | Value (base units) | Status |',
    );
  });

  it('#51 names a scale with no unit beside it, never a bare code', () => {
    const output = {
      dataflow_id: 'BOP',
      key: 'USA.NETCD_T.CAB.USD.A',
      observations: [
        {
          series_key: 'USA.NETCD_T.CAB.USD.A',
          time_period: '2024',
          value: -1_198_628_000_000,
          status: null,
        },
      ],
      series_attributes: { unit: null, scale: '6', decimals: null },
      observation_count: 1,
      staged: false,
      truncated: false,
      source: 'Source: International Monetary Fund, Balance of Payments, https://data.imf.org/',
    };
    const text = (formatResult({ ...output, code_labels: [] })[0] as { text: string }).text;

    expect(text.split('\n')).toContain('**Series:** published in units of 10^6');
  });

  it('#51 describes scale as a publication power of ten and values as base units', () => {
    const schema = z.toJSONSchema(imfQueryDataset.output) as {
      properties: Record<string, JsonSchemaNode>;
    };
    const seriesScale = schema.properties.series_attributes?.properties?.scale?.description ?? '';
    const entryScale =
      schema.properties.series_metadata?.items?.properties?.scale?.description ?? '';
    const value = schema.properties.observations?.items?.properties?.value?.description ?? '';

    for (const scale of [seriesScale, entryScale]) {
      expect(scale).toMatch(/power of ten/i);
      expect(scale).toContain('base units');
    }
    expect(value).toContain('base units');
    expect(imfQueryDataset.description).toContain('base units');
    // Nothing the tool publishes may call scale a multiplier or the values unscaled.
    const published = JSON.stringify({
      description: imfQueryDataset.description,
      input: z.toJSONSchema(imfQueryDataset.input),
      output: schema,
      errors: imfQueryDataset.errors,
    });
    expect(published).not.toMatch(/multiplier|unscaled/i);
  });

  it('omits the Series line only when the series carries no attributes at all', () => {
    const output = {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      observations: MOCK_OBSERVATIONS,
      series_attributes: { unit: null, scale: null, decimals: null },
      observation_count: 3,
      staged: false,
      truncated: false,
      source: 'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    };
    const text = (formatResult({ ...output, code_labels: [] })[0] as { text: string }).text;

    expect(text).not.toContain('**Series:**');
  });

  it('formats canvas spill path with canvas_id and table_name', () => {
    const output = {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      observations: [],
      series_attributes: MOCK_SERIES_ATTRS,
      observation_count: 5000,
      staged: true,
      truncated: true,
      canvas_id: 'canvas-abc',
      table_name: 'spilled_abc123',
      retrieval_guidance:
        'Call imf_dataframe_describe first, then imf_dataframe_query against the staged table.',
      source: 'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    };
    const blocks = formatResult({ ...output, code_labels: [] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('canvas-abc');
    expect(text).toContain('spilled_abc123');
    expect(text).toContain('5000');
    expect(text).toContain('imf_dataframe_query');
    expect(text).toContain('Source: International Monetary Fund');
  });

  // -------------------------------------------------------------------------
  // #7: null-padding filter
  // -------------------------------------------------------------------------

  it('filters null-value + null-status padding rows from returned observations', async () => {
    const withPadding = [
      { series_key: 'FRA.CPI.M', time_period: '1900-M01', value: null, status: null }, // padding
      { series_key: 'FRA.CPI.M', time_period: '1900-M02', value: null, status: null }, // padding
      { series_key: 'FRA.CPI.M', time_period: '1955-M01', value: 42.3, status: null }, // real
    ];
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: withPadding });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    // Key with 3 segments to match MOCK_STRUCTURE (COUNTRY.INDICATOR.FREQUENCY)
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'FRA.CPI.M' });
    const result = await imfQueryDataset.handler(input, ctx);

    // Only the real observation should be returned
    expect(result.observations).toHaveLength(1);
    expect(result.observations[0]!.time_period).toBe('1955-M01');
    expect(result.observations[0]!.value).toBe(42.3);
    expect(result.observation_count).toBe(1);
  });

  it('preserves null-value rows where status is non-null (official missing-value markers)', async () => {
    const withStatusRow = [
      { series_key: 'USA.CPI.M', time_period: '2020-M01', value: null, status: 'E' }, // keep — has status
      { series_key: 'USA.CPI.M', time_period: '2020-M02', value: null, status: null }, // drop — padding
      { series_key: 'USA.CPI.M', time_period: '2020-M03', value: 105.5, status: null }, // keep — has value
    ];
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: withStatusRow });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'USA.CPI.M' });
    const result = await imfQueryDataset.handler(input, ctx);

    expect(result.observations).toHaveLength(2);
    expect(result.observations.some((o) => o.status === 'E')).toBe(true);
    expect(result.observations.some((o) => o.value === 105.5)).toBe(true);
  });

  it('throws no_data when all observations are null-padding (post-filter)', async () => {
    const allPadding = [
      { series_key: 'FRA.CPI.M', time_period: '1900-M01', value: null, status: null },
      { series_key: 'FRA.CPI.M', time_period: '1900-M02', value: null, status: null },
    ];
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: allPadding });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'FRA.CPI.M' });

    await expect(imfQueryDataset.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_data' },
    });
  });

  // -------------------------------------------------------------------------
  // #57: a not-available status is padding too
  // -------------------------------------------------------------------------

  /**
   * Null-value rows as `ER`, `CPI`, `FAS`, `FSIBSIS` and `IIPCC` ship them once
   * STATUS decodes, beside rows with values. `NA`, `n.a.` and `na` say only that
   * the value is not available, which a null value already says; every other
   * status says something the null does not.
   */
  const STATUS_ROWS = [
    { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M01', value: null, status: 'NA' },
    { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M02', value: null, status: 'n.a.' },
    { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M03', value: null, status: 'na' },
    { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M04', value: null, status: null },
    { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M05', value: null, status: 'C' },
    {
      series_key: 'HTI.XDC_USD.PA_RT.M',
      time_period: '1991-M06',
      value: null,
      status: '/temporarily removed 148118',
    },
    { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M07', value: null, status: 'T' },
    { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M08', value: 7.3, status: 'NA' },
    { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M09', value: 7.45, status: 'T' },
    { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M10', value: 7.5, status: null },
  ];
  const KEPT_STATUS_PERIODS = [
    '1991-M05',
    '1991-M06',
    '1991-M07',
    '1991-M08',
    '1991-M09',
    '1991-M10',
  ];

  /** `ER`'s four-position key shape, codelists empty so any code passes unchecked. */
  const serveErRows = (observations: typeof STATUS_ROWS) => {
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dataflowId: 'ER',
      keyFormat: 'COUNTRY.INDICATOR.TYPE_OF_TRANSFORMATION.FREQUENCY',
      dimensions: ['COUNTRY', 'INDICATOR', 'TYPE_OF_TRANSFORMATION', 'FREQUENCY'].map(
        (id, position) => ({ id, name: id, position, codelist: [] }),
      ),
    });
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations });
  };

  it('#57 drops a null value whose only status is NA, n.a. or na, and keeps every other status', async () => {
    serveErRows(STATUS_ROWS);

    const response = await runToolContract(imfQueryDataset, {
      dataflow_id: 'ER',
      key: 'HTI.XDC_USD.PA_RT.M',
    });
    const structured = response.structuredContent as {
      observations: Array<{ time_period: string; value: number | null; status: string | null }>;
      observation_count: number;
    };
    const text = (response.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n');

    expect(structured.observations.map((obs) => obs.time_period)).toEqual(KEPT_STATUS_PERIODS);
    expect(structured.observation_count).toBe(KEPT_STATUS_PERIODS.length);
    expect(structured.observations.find((obs) => obs.time_period === '1991-M09')).toEqual({
      series_key: 'HTI.XDC_USD.PA_RT.M',
      time_period: '1991-M09',
      value: 7.45,
      status: 'T',
    });
    for (const period of ['1991-M01', '1991-M02', '1991-M03', '1991-M04']) {
      expect(text).not.toContain(period);
    }
    expect(text).toContain('| HTI.XDC_USD.PA_RT.M | 1991-M09 | 7.45 | T |');
    expect(text).toContain('| HTI.XDC_USD.PA_RT.M | 1991-M05 | — | C |');
    expect(text).toContain('| HTI.XDC_USD.PA_RT.M | 1991-M06 | — | /temporarily removed 148118 |');
    expect(text).toContain('| HTI.XDC_USD.PA_RT.M | 1991-M08 | 7.3 | NA |');
  });

  it('#57 stages the same rows on the canvas path', async () => {
    let staged: Array<Record<string, unknown>> = [];
    const registerTable = vi.fn(
      async (_tableName: string, rows: Array<Record<string, unknown>>) => {
        if (!_tableName.endsWith('_codes')) staged = rows;
        return { tableName: 'imf_status', rowCount: rows.length, columns: [] };
      },
    );
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
      acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-status', registerTable }),
    });
    serveErRows(STATUS_ROWS);

    const result = await imfQueryDataset.handler(
      imfQueryDataset.input.parse({
        dataflow_id: 'ER',
        key: 'HTI.XDC_USD.PA_RT.M',
        output_mode: 'canvas',
      }),
      createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors }),
    );

    expect(result.staged).toBe(true);
    expect(staged.map((row) => [row.time_period, row.value, row.status])).toEqual([
      ['1991-M05', null, 'C'],
      ['1991-M06', null, '/temporarily removed 148118'],
      ['1991-M07', null, 'T'],
      ['1991-M08', 7.3, 'NA'],
      ['1991-M09', 7.45, 'T'],
      ['1991-M10', 7.5, null],
    ]);
  });

  it('#57 reports no_data when every row is a null value marked not available', async () => {
    serveErRows(STATUS_ROWS.slice(0, 4));

    const error = contractError(
      await runToolContract(imfQueryDataset, { dataflow_id: 'ER', key: 'HTI.XDC_USD.PA_RT.M' }),
    );

    expect(error.data).toMatchObject({ reason: 'no_data' });
  });

  // -------------------------------------------------------------------------
  // #6: period filtering
  // -------------------------------------------------------------------------

  it('filters observations before start_period', async () => {
    // Observations: 2019, 2020, 2021, 2022; start_period: 2020
    const observations = [
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2019', value: 2.3, status: null },
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2020', value: 3.5, status: null },
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2021', value: 5.1, status: null },
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2022', value: 2.8, status: null },
    ];
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      start_period: '2020',
    });
    const result = await imfQueryDataset.handler(input, ctx);

    expect(result.observations.map((o) => o.time_period)).toEqual(['2020', '2021', '2022']);
  });

  it('filters observations after end_period', async () => {
    const observations = [
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2019', value: 2.3, status: null },
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2020', value: 3.5, status: null },
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2021', value: 5.1, status: null },
    ];
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      end_period: '2020',
    });
    const result = await imfQueryDataset.handler(input, ctx);

    expect(result.observations.map((o) => o.time_period)).toEqual(['2019', '2020']);
  });

  it('filters observations to [start_period, end_period] range', async () => {
    const observations = [
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2018', value: 1.0, status: null },
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2019', value: 2.3, status: null },
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2020', value: 3.5, status: null },
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2021', value: 5.1, status: null },
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2022', value: 2.8, status: null },
    ];
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      start_period: '2019',
      end_period: '2021',
    });
    const result = await imfQueryDataset.handler(input, ctx);

    expect(result.observations.map((o) => o.time_period)).toEqual(['2019', '2020', '2021']);
  });

  it('normalizes upstream YYYY-MNN monthly format against YYYY-MM input', async () => {
    // Upstream emits "1956-M01"; input start_period uses "YYYY-MM" format.
    // Use 3-segment key to match mock structure.
    const observations = [
      { series_key: 'USA.CPI.M', time_period: '1955-M12', value: 10.0, status: null },
      { series_key: 'USA.CPI.M', time_period: '1956-M01', value: 11.0, status: null },
      { series_key: 'USA.CPI.M', time_period: '1956-M06', value: 12.0, status: null },
      { series_key: 'USA.CPI.M', time_period: '1957-M01', value: 13.0, status: null },
    ];
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: 'USA.CPI.M',
      start_period: '1956-01', // YYYY-MM input format
      end_period: '1956-06', // YYYY-MM input format
    });
    const result = await imfQueryDataset.handler(input, ctx);

    // Should include 1956-M01 and 1956-M06, exclude 1955-M12 and 1957-M01
    expect(result.observations.map((o) => o.time_period)).toEqual(['1956-M01', '1956-M06']);
  });

  it('returns all observations when no period filter is set', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'USA.NGDP_RPCH.A' });
    const result = await imfQueryDataset.handler(input, ctx);

    expect(result.observations).toHaveLength(MOCK_OBSERVATIONS.length);
  });

  // -------------------------------------------------------------------------
  // #11: period input validation (malformed + reversed ranges)
  // -------------------------------------------------------------------------

  it('rejects a malformed start_period before any upstream call', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      start_period: 'not-a-period',
    });

    await expect(imfQueryDataset.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_period_format' },
    });
    // Known-bad input is rejected before touching the network.
    expect(mockSvc.findDataflow).not.toHaveBeenCalled();
    expect(mockSvc.fetchData).not.toHaveBeenCalled();
  });

  it('rejects a malformed end_period', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      end_period: 'garbage',
    });

    await expect(imfQueryDataset.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_period_format' },
    });
  });

  it('rejects a reversed range (start_period > end_period)', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      start_period: '2024',
      end_period: '2020',
    });

    await expect(imfQueryDataset.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_period_range' },
    });
    // Rejected before the upstream data fetch.
    expect(mockSvc.fetchData).not.toHaveBeenCalled();
  });

  it('accepts a valid forward range and returns the filtered series', async () => {
    const observations = [
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2009', value: 1.0, status: null },
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2010', value: 2.0, status: null },
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2015', value: 3.0, status: null },
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2020', value: 4.0, status: null },
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2021', value: 5.0, status: null },
    ];
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      start_period: '2010',
      end_period: '2020',
    });
    const result = await imfQueryDataset.handler(input, ctx);

    expect(result.observations.map((o) => o.time_period)).toEqual(['2010', '2015', '2020']);
  });

  // -------------------------------------------------------------------------
  // #5: no_data availability enrichment
  // -------------------------------------------------------------------------

  /**
   * The availability endpoint answers two different questions depending on
   * whether a code is pinned, and the handler asks both. Mocking by scope is what
   * keeps a test honest about which answer it is exercising — a single mock
   * returning one object for both calls describes a response the API never gives.
   */
  const availability = (
    seriesCount: number,
    availableCodes: Record<string, { codes: string[]; count: number }> = {},
    time: { start: string | null; end: string | null } = { start: null, end: null },
  ) => ({
    series_count: seriesCount,
    available_codes: availableCodes,
    time_period_start: time.start,
    time_period_end: time.end,
  });

  type Availability = ReturnType<typeof availability>;

  /** Serve one availability response for the key-scoped probe and another for the dataflow-wide one. */
  const availabilityByScope = (
    keyed: Availability | null,
    dataflowWide: Availability | null = null,
  ) => {
    mockSvc.fetchAvailabilityConstraint.mockImplementation((_flow: string, code: string) =>
      Promise.resolve(code === '' ? dataflowWide : keyed),
    );
  };

  it('enriches no_data error with "not covered" message when series_count is 0', async () => {
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: [] });
    // EER holds 732 series; TUR is simply not one of the countries covered.
    availabilityByScope(
      availability(0),
      availability(732, { COUNTRY: { count: 2, codes: ['USA', 'GBR'] } }),
    );
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'EER', key: 'TUR.REER_IX.M' });

    const err = await captureMcpError(() => imfQueryDataset.handler(input, ctx));
    expect(err.data?.reason).toBe('no_data');
    // Message should communicate zero-series coverage for TUR
    expect(err.message).toContain('0 series');
    expect(err.message).toContain('TUR');
  });

  it('enriches no_data error with available codes when series_count > 0', async () => {
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: [] });
    mockSvc.fetchAvailabilityConstraint.mockResolvedValue({
      series_count: 9,
      available_codes: {
        INDICATOR: { count: 2, codes: ['DISR_RT_PT_A_PT', 'MFS135_RT_PT_A_PT'] },
        FREQ: { count: 2, codes: ['A', 'M'] },
      },
      time_period_start: '1964-01-01',
      time_period_end: '2026-04-30',
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'MFS_IR',
      key: 'TUR.MFS135_XDC_RT_PT_A_PT.M',
    });

    const err = await captureMcpError(() => imfQueryDataset.handler(input, ctx));
    expect(err.data?.reason).toBe('no_data');
    // Should mention that series exist but combination is wrong
    expect(err.message).toContain('9 series');
    expect(err.message).toContain('DISR_RT_PT_A_PT');
    // Should mention time range
    expect(err.message).toContain('1964');
    expect(err.data?.availability).toMatchObject({ series_count: 9 });
  });

  it('degrades to generic no_data message when availability fetch fails', async () => {
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: [] });
    mockSvc.fetchAvailabilityConstraint.mockResolvedValue(null);
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'ZZZ.NGDP_RPCH.A' });

    const err = await captureMcpError(() => imfQueryDataset.handler(input, ctx));
    expect(err.data?.reason).toBe('no_data');
    // Generic message — no availability context
    expect(err.data?.availability).toBeUndefined();
    expect(err.message).toContain('No data returned');
  });

  it('formats period range without caveat note', () => {
    const output = {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      start_period: '2020',
      end_period: '2022',
      observations: MOCK_OBSERVATIONS,
      series_attributes: MOCK_SERIES_ATTRS,
      observation_count: 3,
      staged: false,
      truncated: false,
      source: 'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    };
    const blocks = formatResult({ ...output, code_labels: [] });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('2020');
    expect(text).toContain('2022');
    // No longer emits the "full available series" caveat
    expect(text).not.toContain('full available series');
    expect(text).not.toContain('may extend beyond');
    expect(text.split('\n')).toContain('**Period:** 2020 – 2022');
  });

  /** The rendered Period line for a result echoing the given bounds. */
  const periodLine = (bounds: { start_period?: string; end_period?: string }) =>
    (
      formatResult({
        code_labels: [],
        dataflow_id: 'WEO',
        key: 'USA.NGDP_RPCH.A',
        ...bounds,
        observations: MOCK_OBSERVATIONS,
        series_attributes: MOCK_SERIES_ATTRS,
        observation_count: 3,
        staged: false,
        truncated: false,
        source:
          'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
      })[0] as { text: string }
    ).text
      .split('\n')
      .find((line) => line.startsWith('**Period:**'));

  it('says which bound a lone end_period or start_period is', () => {
    expect(periodLine({ end_period: '2020' })).toBe('**Period:** through 2020');
    expect(periodLine({ start_period: '2020' })).toBe('**Period:** from 2020');
    expect(periodLine({ start_period: '2020', end_period: '2022' })).toBe(
      '**Period:** 2020 – 2022',
    );
    expect(periodLine({})).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // #21: a bound covers the whole period it names
  // -------------------------------------------------------------------------

  /**
   * Observation sets at each frequency the portal publishes, straddling 2023 on
   * both sides. The FREQUENCY availability constraint reports five codes with
   * data catalog-wide — A, S, Q, M, D — and each emits its own label shape.
   */
  const ANNUAL = ['2022', '2023', '2024'];
  // Semi-annual labels (PIP).
  const SEMIANNUAL = ['2022-S2', '2023-S1', '2023-S2', '2024-S1'];
  const QUARTERLY = ['2022-Q4', '2023-Q1', '2023-Q2', '2023-Q3', '2023-Q4', '2024-Q1'];
  // Monthly labels arrive in the upstream YYYY-MNN form, not the YYYY-MM input form.
  const MONTHLY = ['2022-M12', '2023-M01', '2023-M06', '2023-M12', '2024-M01'];
  // Daily labels (IRFCL, CCI).
  const DAILY = ['2022-12-30', '2023-01-05', '2023-06-15', '2023-12-29', '2024-01-04'];

  /** Run a query over the given period labels and return the labels that survive filtering. */
  const periodsReturned = async (
    timePeriods: string[],
    bounds: { start_period?: string; end_period?: string },
  ): Promise<string[]> => {
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      observations: timePeriods.map((time_period, i) => ({
        series_key: 'USA.NGDP_RPCH.A',
        time_period,
        value: i + 1,
        status: null,
      })),
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      ...bounds,
    });
    const result = await imfQueryDataset.handler(input, ctx);
    return result.observations.map((o) => o.time_period);
  };

  /**
   * Every combination of bound granularity against observation granularity, both
   * directions. The rule under test: a bound expands to the inclusive edge of the
   * period it names, and an observation is kept when its own period overlaps.
   */
  const PERIOD_CASES: Array<{
    name: string;
    data: string[];
    bounds: { start_period?: string; end_period?: string };
    expected: string[];
  }> = [
    // -- end bound coarser than the data: the reported defect ------------------
    {
      name: 'annual end bound keeps every month of the year it names',
      data: MONTHLY,
      bounds: { end_period: '2023' },
      expected: ['2022-M12', '2023-M01', '2023-M06', '2023-M12'],
    },
    {
      name: 'annual end bound keeps every quarter of the year it names',
      data: QUARTERLY,
      bounds: { end_period: '2023' },
      expected: ['2022-Q4', '2023-Q1', '2023-Q2', '2023-Q3', '2023-Q4'],
    },
    {
      name: 'annual end bound against annual data',
      data: ANNUAL,
      bounds: { end_period: '2023' },
      expected: ['2022', '2023'],
    },
    {
      name: 'quarterly end bound keeps every month of the quarter it names',
      data: MONTHLY,
      bounds: { end_period: '2023-Q1' },
      expected: ['2022-M12', '2023-M01'],
    },
    {
      name: 'quarterly bounds reach the quarter’s closing month, not just its first two',
      data: ['2022-M12', '2023-M01', '2023-M03', '2023-M04'],
      bounds: { start_period: '2023-Q1', end_period: '2023-Q1' },
      expected: ['2023-M01', '2023-M03'],
    },
    // -- start bound coarser than the data ------------------------------------
    {
      name: 'annual start bound admits the first month of the year it names',
      data: MONTHLY,
      bounds: { start_period: '2023' },
      expected: ['2023-M01', '2023-M06', '2023-M12', '2024-M01'],
    },
    {
      name: 'annual start bound admits the first quarter of the year it names',
      data: QUARTERLY,
      bounds: { start_period: '2023' },
      expected: ['2023-Q1', '2023-Q2', '2023-Q3', '2023-Q4', '2024-Q1'],
    },
    {
      name: 'annual start bound against annual data',
      data: ANNUAL,
      bounds: { start_period: '2023' },
      expected: ['2023', '2024'],
    },
    {
      name: 'quarterly start bound admits only months from that quarter on',
      data: MONTHLY,
      bounds: { start_period: '2023-Q4' },
      expected: ['2023-M12', '2024-M01'],
    },
    // -- bound finer than the data: overlap, not containment -------------------
    {
      name: 'quarterly end bound keeps the annual observation it falls inside',
      data: ANNUAL,
      bounds: { end_period: '2023-Q1' },
      expected: ['2022', '2023'],
    },
    {
      name: 'quarterly start bound keeps the annual observation it falls inside',
      data: ANNUAL,
      bounds: { start_period: '2023-Q4' },
      expected: ['2023', '2024'],
    },
    {
      name: 'monthly end bound keeps the quarter it falls inside',
      data: QUARTERLY,
      bounds: { end_period: '2023-02' },
      expected: ['2022-Q4', '2023-Q1'],
    },
    {
      name: 'monthly start bound keeps the quarter it falls inside',
      data: QUARTERLY,
      bounds: { start_period: '2023-11' },
      expected: ['2023-Q4', '2024-Q1'],
    },
    // -- equal bounds ---------------------------------------------------------
    {
      name: 'equal annual bounds select the whole year from monthly data',
      data: MONTHLY,
      bounds: { start_period: '2023', end_period: '2023' },
      expected: ['2023-M01', '2023-M06', '2023-M12'],
    },
    {
      name: 'equal annual bounds select the single annual observation',
      data: ANNUAL,
      bounds: { start_period: '2023', end_period: '2023' },
      expected: ['2023'],
    },
    {
      name: 'equal quarterly bounds select the single quarter',
      data: QUARTERLY,
      bounds: { start_period: '2023-Q2', end_period: '2023-Q2' },
      expected: ['2023-Q2'],
    },
    {
      name: 'equal monthly bounds select the single month across input/upstream formats',
      data: MONTHLY,
      bounds: { start_period: '2023-06', end_period: '2023-06' },
      expected: ['2023-M06'],
    },
    // -- both bounds, mixed granularity ---------------------------------------
    {
      name: 'quarterly start with annual end keeps the whole final year',
      data: QUARTERLY,
      bounds: { start_period: '2022-Q1', end_period: '2023' },
      expected: ['2022-Q4', '2023-Q1', '2023-Q2', '2023-Q3', '2023-Q4'],
    },
    {
      name: 'matching monthly bounds behave as before (control)',
      data: MONTHLY,
      bounds: { start_period: '2023-01', end_period: '2023-12' },
      expected: ['2023-M01', '2023-M06', '2023-M12'],
    },
    // -- semi-annual observations (PIP) ---------------------------------------
    {
      name: 'annual bounds select both halves of the year from semi-annual data',
      data: SEMIANNUAL,
      bounds: { start_period: '2023', end_period: '2023' },
      expected: ['2023-S1', '2023-S2'],
    },
    {
      name: 'a semi-annual bound selects the half it names',
      data: SEMIANNUAL,
      bounds: { start_period: '2023-S2', end_period: '2023-S2' },
      expected: ['2023-S2'],
    },
    {
      name: 'a quarterly bound keeps the half-year it falls inside',
      data: SEMIANNUAL,
      bounds: { start_period: '2023-Q3', end_period: '2023-Q3' },
      expected: ['2023-S2'],
    },
    {
      name: 'a semi-annual bound against monthly data covers its six months',
      data: MONTHLY,
      bounds: { start_period: '2023-S1', end_period: '2023-S1' },
      expected: ['2023-M01', '2023-M06'],
    },
    // -- daily observations (IRFCL, CCI) --------------------------------------
    {
      name: 'annual bounds select every day of the year from daily data',
      data: DAILY,
      bounds: { start_period: '2023', end_period: '2023' },
      expected: ['2023-01-05', '2023-06-15', '2023-12-29'],
    },
    {
      name: 'a monthly bound selects only that month of daily data',
      data: DAILY,
      bounds: { start_period: '2023-06', end_period: '2023-06' },
      expected: ['2023-06-15'],
    },
    {
      name: 'a daily bound discriminates within a month, not just to the month',
      data: DAILY,
      bounds: { start_period: '2023-01-06' },
      expected: ['2023-06-15', '2023-12-29', '2024-01-04'],
    },
    {
      name: 'a daily end bound is inclusive of the day it names',
      data: DAILY,
      bounds: { end_period: '2023-01-05' },
      expected: ['2022-12-30', '2023-01-05'],
    },
    {
      name: 'a daily start bound is inclusive of the day it names',
      data: DAILY,
      bounds: { start_period: '2023-06-15' },
      expected: ['2023-06-15', '2023-12-29', '2024-01-04'],
    },
    {
      name: 'a daily bound keeps the month it falls inside',
      data: MONTHLY,
      bounds: { start_period: '2023-06-15', end_period: '2023-06-15' },
      expected: ['2023-M06'],
    },
  ];

  for (const { name, data, bounds, expected } of PERIOD_CASES) {
    it(`#21 ${name}`, async () => {
      await expect(periodsReturned(data, bounds)).resolves.toEqual(expected);
    });
  }

  it('#21 accepts a forward range whose bounds differ in granularity', async () => {
    // "2023-Q2" sorts after "2023" as a string, but Q2 2023 starts inside 2023 —
    // the range is forward and must not be rejected as reversed.
    await expect(
      periodsReturned(QUARTERLY, { start_period: '2023-Q2', end_period: '2023' }),
    ).resolves.toEqual(['2023-Q2', '2023-Q3', '2023-Q4']);
  });

  it('#21 still rejects a genuinely reversed range at mixed granularity', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      start_period: '2024-Q1',
      end_period: '2023',
    });

    await expect(imfQueryDataset.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_period_range' },
    });
  });

  it('#21 rejects an out-of-range month, quarter, half, or day as a format error', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    for (const start_period of [
      '2023-13',
      '2023-00',
      '2023-Q5',
      '2023-Q0',
      '2023-S0',
      '2023-S3',
      '2023-06-32',
      '2023-06-00',
      '2023-13-01',
    ]) {
      const input = imfQueryDataset.input.parse({
        dataflow_id: 'WEO',
        key: 'USA.NGDP_RPCH.A',
        start_period,
      });
      await expect(imfQueryDataset.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_period_format' },
      });
    }
  });

  it('#35 rejects calendar-invalid daily bounds before every upstream call', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    for (const start_period of ['2023-02-29', '2023-02-30', '2023-04-31', '2023-11-31']) {
      const input = imfQueryDataset.input.parse({
        dataflow_id: 'WEO',
        key: 'USA.NGDP_RPCH.A',
        start_period,
      });
      await expect(imfQueryDataset.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_period_format', field: 'start_period', value: start_period },
      });
    }

    expect(mockSvc.findDataflow).not.toHaveBeenCalled();
    expect(mockSvc.fetchDataflowStructure).not.toHaveBeenCalled();
    expect(mockSvc.fetchData).not.toHaveBeenCalled();
  });

  it('#35 accepts a valid leap day and preserves non-daily period controls', async () => {
    for (const start_period of ['2024-02-29', '2024', '2024-S1', '2024-Q1', '2024-02']) {
      await expect(periodsReturned(['2024'], { start_period })).resolves.toEqual(['2024']);
    }
  });

  it('#21 accepts every label shape the portal emits as a bound, so time_period round-trips', async () => {
    // Each of these is a label some dataflow returns in time_period; a caller
    // that feeds one back as a bound must not be told it is malformed.
    for (const start_period of [
      '2023',
      '2023-S1',
      '2023-Q1',
      '2023-01',
      '2023-M01',
      '2023-01-05',
    ]) {
      await expect(periodsReturned(['2023'], { start_period })).resolves.toEqual(['2023']);
    }
  });

  it('#98 applies overlap to weeks in either direction across New Year', async () => {
    const weeks = ['2025-W52', '2026-W01', '2026-W02'];
    await expect(periodsReturned(weeks, { end_period: '2025' })).resolves.toEqual([
      '2025-W52',
      '2026-W01',
    ]);
    await expect(periodsReturned(weeks, { start_period: '2026' })).resolves.toEqual([
      '2026-W01',
      '2026-W02',
    ]);
    await expect(
      periodsReturned(['2024', '2025', '2026', '2027'], {
        start_period: '2026-W01',
        end_period: '2026-W01',
      }),
    ).resolves.toEqual(['2025', '2026']);
  });

  it.each(['start_period', 'end_period'])(
    '#98 refuses nonexistent weeks in %s before fetching',
    async (field) => {
      for (const label of ['2026-W00', '2025-W53', '2026-W54']) {
        const call = await runToolContract(imfQueryDataset, {
          dataflow_id: 'WEO',
          key: 'USA.NGDP_RPCH.A',
          [field]: label,
        });
        expect(contractError(call).data).toMatchObject({
          reason: 'invalid_period_format',
          field,
          value: label,
        });
        expect(JSON.stringify(call.content)).toContain('YYYY-Wnn');
      }
      expect(mockSvc.findDataflow).not.toHaveBeenCalled();
    },
  );

  it('#21 keeps observation labels it cannot parse rather than filtering them out', async () => {
    // A shape the portal does not emit today. Dropping the row would lose data
    // over a label the parser simply does not know.
    await expect(
      periodsReturned(['2023-X07', '2023-M06', '2024-M01'], { end_period: '2023' }),
    ).resolves.toEqual(['2023-X07', '2023-M06']);
  });

  /** Run the full tool envelope over the given labels, as a client receives it. */
  const contractWith = async (timePeriods: string[], bounds: Record<string, string>) => {
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      observations: timePeriods.map((time_period) => ({
        series_key: 'USA.NGDP_RPCH.A',
        time_period,
        value: 1,
        status: null,
      })),
    });
    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
      ...bounds,
    });
    return {
      notice: (result.structuredContent as Record<string, unknown>).notice as string | undefined,
      text: (result.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n'),
    };
  };

  it('#21 discloses that an unparsed label was returned outside the requested range', async () => {
    const { notice, text } = await contractWith(['2023-X07', '2023-M06'], { end_period: '2023' });

    // Silence here is what let a coarse bound quietly drop a year — the caller
    // must be able to see the range did not apply to these rows.
    expect(notice).toContain('2023-X07');
    expect(notice).toContain('1 observation(s)');
    expect(notice).toContain('unfiltered');
    // And it has to reach content[], not only structuredContent.
    expect(text).toContain('2023-X07');
  });

  it('#21 stays quiet when every label parsed', async () => {
    const { notice } = await contractWith(MONTHLY, { end_period: '2023' });
    expect(notice).toBeUndefined();
  });

  it('#21 stays quiet about unparsed labels when no bound was requested', async () => {
    // Nothing was filtered, so there is no unapplied range to disclose.
    const { notice } = await contractWith(['2023-X07', '2023-M06'], {});
    expect(notice).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // #22: a range that empties a non-empty response is not a coverage failure
  // -------------------------------------------------------------------------

  const CPI_OBSERVATIONS = [
    { series_key: 'USA.CPI.M', time_period: '1950-M01', value: 24.1, status: null },
    { series_key: 'USA.CPI.M', time_period: '2023-M06', value: 304.0, status: null },
    { series_key: 'USA.CPI.M', time_period: '2026-M06', value: 330.2, status: null },
  ];

  it('#22 reports no_data_in_range when the requested range excludes every observation', async () => {
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      observations: CPI_OBSERVATIONS,
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'CPI',
      key: 'USA.CPI.M',
      start_period: '1800',
      end_period: '1801',
    });

    const err = await captureMcpError(() => imfQueryDataset.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data?.reason).toBe('no_data_in_range');
    // The message names the requested range, the range the data occupies, and how much was excluded.
    expect(err.message).toContain('1800 – 1801');
    expect(err.message).toContain('1950-M01 – 2026-M06');
    expect(err.message).toContain('3 observation(s)');
    expect(err.data?.available_range).toEqual({ first: '1950-M01', last: '2026-M06' });
    expect(err.data?.excluded_observation_count).toBe(3);
  });

  it('#22 names a lone bound as the one it is in the no_data_in_range message', async () => {
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      observations: CPI_OBSERVATIONS,
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });

    const fromErr = await captureMcpError(() =>
      imfQueryDataset.handler(
        imfQueryDataset.input.parse({ dataflow_id: 'CPI', key: 'USA.CPI.M', start_period: '2027' }),
        ctx,
      ),
    );
    expect(fromErr.data?.reason).toBe('no_data_in_range');
    expect(fromErr.message).toContain('(from 2027)');

    const throughErr = await captureMcpError(() =>
      imfQueryDataset.handler(
        imfQueryDataset.input.parse({ dataflow_id: 'CPI', key: 'USA.CPI.M', end_period: '1900' }),
        ctx,
      ),
    );
    expect(throughErr.data?.reason).toBe('no_data_in_range');
    expect(throughErr.message).toContain('(through 1900)');
  });

  it('#22 points recovery at the period bounds, not at the key', async () => {
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      observations: CPI_OBSERVATIONS,
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'CPI',
      key: 'USA.CPI.M',
      start_period: '1800',
      end_period: '1801',
    });

    const err = await captureMcpError(() => imfQueryDataset.handler(input, ctx));
    expect(recoveryHint(err)).toContain('start_period');
    expect(recoveryHint(err)).toContain('end_period');
    expect(recoveryHint(err)).toContain('valid');
    // No availability enrichment — it would list the caller's own codes as the
    // ones that do have data and send them to change the key.
    expect(err.data?.availability).toBeUndefined();
  });

  it('#22 does not spend an availability lookup on a range failure', async () => {
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      observations: CPI_OBSERVATIONS,
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'CPI',
      key: 'USA.CPI.M',
      start_period: '1800',
      end_period: '1801',
    });

    try {
      await imfQueryDataset.handler(input, ctx);
    } catch {
      // The throw is expected; this test asserts the availability lookup was skipped.
    }
    expect(mockSvc.fetchAvailabilityConstraint).not.toHaveBeenCalled();
  });

  it('#22 keeps reporting no_data when upstream itself returned nothing', async () => {
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: [] });
    mockSvc.fetchAvailabilityConstraint.mockResolvedValue({
      series_count: 150,
      available_codes: { FREQUENCY: { count: 3, codes: ['A', 'M', 'Q'] } },
      time_period_start: '1950-01-01',
      time_period_end: '2026-06-30',
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'CPI',
      key: 'USA.ZZZ.M',
      start_period: '2020',
      end_period: '2024',
    });

    const err = await captureMcpError(() => imfQueryDataset.handler(input, ctx));
    expect(err.data?.reason).toBe('no_data');
    expect(err.data?.availability).toMatchObject({ series_count: 150 });
  });

  it('#22 reports no_data, not no_data_in_range, when every row was null padding', async () => {
    // Padding removal happens before the range check; nothing real survived it,
    // so this is a coverage question and #7's fallthrough must still hold.
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      observations: [
        { series_key: 'FRA.CPI.M', time_period: '1900-M01', value: null, status: null },
        { series_key: 'FRA.CPI.M', time_period: '1900-M02', value: null, status: null },
      ],
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: 'FRA.CPI.M',
      start_period: '2020',
    });

    const err = await captureMcpError(() => imfQueryDataset.handler(input, ctx));
    expect(err.data?.reason).toBe('no_data');
  });

  it('#22 declares no_data_in_range in the error contract', () => {
    const entry = imfQueryDataset.errors?.find((e) => e.reason === 'no_data_in_range');
    expect(entry?.code).toBe(JsonRpcErrorCode.NotFound);
    expect(entry?.recovery).toContain('start_period');
  });

  // -------------------------------------------------------------------------
  // #23: empty key segments are rejected; * is the wildcard
  // -------------------------------------------------------------------------

  it('#23 rejects an empty key segment before the data fetch and names * in the message', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: '.NGDP_RPCH.A' });

    const err = await captureMcpError(() => imfQueryDataset.handler(input, ctx));
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data?.reason).toBe('empty_key_segment');
    expect(err.message).toContain('*');
    // Names the position and the dimension sitting there.
    expect(err.message).toContain('position 1 (COUNTRY)');
    expect(err.data?.emptyPositions).toEqual([1]);
    // Never sent upstream to come back as a misdiagnosed no_data.
    expect(mockSvc.fetchData).not.toHaveBeenCalled();
    expect(mockSvc.fetchAvailabilityConstraint).not.toHaveBeenCalled();
  });

  it('#23 rejects an interior empty segment and reports every blank position', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: '..A' });

    const err = await captureMcpError(() => imfQueryDataset.handler(input, ctx));
    expect(err.data?.reason).toBe('empty_key_segment');
    expect(err.data?.emptyPositions).toEqual([1, 2]);
    expect(err.data?.keyFormat).toBe('COUNTRY.INDICATOR.FREQUENCY');
  });

  it('#23 treats a whitespace-only segment as empty', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'USA. .A' });

    await expect(imfQueryDataset.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'empty_key_segment' },
    });
  });

  it('#23 passes a * wildcard through to the data fetch unchanged', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: '*.NGDP_RPCH.A',
      start_period: '1990',
      end_period: '2024',
    });

    const result = await imfQueryDataset.handler(input, ctx);
    expect(mockSvc.fetchData).toHaveBeenCalledWith(
      'IMF.RES',
      'WEO',
      '9.0.0',
      '*.NGDP_RPCH.A',
      '1990',
      '2024',
      expect.anything(),
      expect.anything(),
      undefined,
      false,
      MOCK_STRUCTURE,
      false,
    );
    expect(result.key).toBe('*.NGDP_RPCH.A');
  });

  it('#23 documents the * wildcard on the key parameter and the tool description', () => {
    const keyDescription = imfQueryDataset.input.shape.key.description ?? '';
    expect(keyDescription).toContain('*');
    expect(keyDescription).toMatch(/\*\.NGDP_RPCH\.A/);
    expect(imfQueryDataset.description).toContain('*');
  });

  it('#35 advertises calendar validity in the public daily-period contract and recovery', () => {
    const startDescription = imfQueryDataset.input.shape.start_period.description ?? '';
    const recovery = imfQueryDataset.errors?.find(
      (entry) => entry.reason === 'invalid_period_format',
    )?.recovery;

    expect(startDescription).toContain('calendar-valid YYYY-MM-DD');
    expect(recovery).toContain('calendar-valid YYYY-MM-DD');
  });

  it('#41 advertises describe-before-query in the tool-level staged-result workflow', () => {
    const description = imfQueryDataset.description;

    expect(description).toContain('imf_dataframe_describe');
    expect(description).toContain('imf_dataframe_query');
    expect(description.indexOf('imf_dataframe_describe')).toBeLessThan(
      description.indexOf('imf_dataframe_query'),
    );
  });

  it('#23 declares empty_key_segment in the error contract', () => {
    const entry = imfQueryDataset.errors?.find((e) => e.reason === 'empty_key_segment');
    expect(entry?.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(entry?.recovery).toContain('*');
  });

  // -------------------------------------------------------------------------
  // #26: the availability code cap is disclosed, never presented as the set
  // -------------------------------------------------------------------------

  const noDataWith = async (
    available_codes: Record<string, { codes: string[]; count: number }>,
  ) => {
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: [] });
    mockSvc.fetchAvailabilityConstraint.mockResolvedValue({
      series_count: 8200,
      available_codes,
      time_period_start: '1980-01-01',
      time_period_end: '2031-12-31',
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'USA.ZZZ.A' });
    return captureMcpError(() => imfQueryDataset.handler(input, ctx));
  };

  it('#26 states how many of how many a capped dimension shows, and still names the codes', async () => {
    const err = await noDataWith({
      COUNTRY: { count: 210, codes: ['ABW', 'AFG', 'AGO'] },
      FREQUENCY: { count: 1, codes: ['A'] },
    });

    expect(err.message).toContain('COUNTRY: 3 of 210 codes with data shown (ABW, AFG, AGO)');
    // The codes are the point — suppressing them leaves nothing to correct against.
    expect(err.message).toContain('ABW');
  });

  it('#26 lists a dimension inside the cap plain, so it reads as complete', async () => {
    const err = await noDataWith({
      FREQUENCY: { count: 3, codes: ['A', 'M', 'Q'] },
      INDICATOR: { count: 46, codes: ['BCA', 'BCA_NGDPD'] },
    });

    // No "of" annotation when codes.length === count — the list is the set.
    expect(err.message).toContain('FREQUENCY: A, M, Q');
    expect(err.message).not.toMatch(/FREQUENCY: \d+ of/);
    expect(err.message).toContain('INDICATOR: 2 of 46 codes with data shown (BCA, BCA_NGDPD)');
  });

  it('#26 #101 discloses the cap once and points recovery at the same scope', async () => {
    const err = await noDataWith({
      COUNTRY: { count: 210, codes: ['ABW', 'AFG'] },
      FREQUENCY: { count: 1, codes: ['A'] },
    });

    expect(err.message).toContain('COUNTRY: 2 of 210 codes with data shown');
    expect(err.message).toContain('FREQUENCY: A');
    expect(recoveryHint(err)).not.toMatch(/COUNTRY:|FREQUENCY:/);
    expect(recoveryHint(err)).toContain('USA.*.*');
    expect(recoveryHint(err)).toContain('available_only=true');
  });

  // -------------------------------------------------------------------------
  // #24: dataflow-list failures are declared and not relabeled
  // -------------------------------------------------------------------------

  it('#24 declares dataflow_list_unavailable alongside structure_unavailable', () => {
    const entry = imfQueryDataset.errors?.find((e) => e.reason === 'dataflow_list_unavailable');
    expect(entry?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(entry?.retryable).toBe(true);
  });

  // -------------------------------------------------------------------------
  // #15: a query resolving to several series keeps each one's own attributes
  // -------------------------------------------------------------------------

  /** Run the two-series WEO query and hand back the tool result. */
  const twoSeriesResult = async () => {
    mockSvc.fetchData.mockResolvedValue(TWO_SERIES_RESULT);
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH+NGDPD.A',
    });
    return imfQueryDataset.handler(input, ctx);
  };

  it('#15 gives each series in a + query its own scale', async () => {
    const result = await twoSeriesResult();

    const byKey = Object.fromEntries(
      (result.series_metadata ?? []).map((series) => [series.series_key, series]),
    );
    expect(byKey['USA.NGDPD.A']?.scale).toBe('9');
    expect(byKey['USA.NGDP_RPCH.A']?.scale).toBe('0');
    // One series carries a unit, the other none — neither may be spread to both.
    expect(byKey['USA.NGDPD.A']?.unit).toBe('US Dollar');
    expect(byKey['USA.NGDP_RPCH.A']?.unit).toBeNull();
  });

  it('#33 carries a per-series unit into series_metadata and the rendered table', async () => {
    // Every series in a dimension-group flow has a unit, and series sharing a
    // key can still disagree on it: on WEO the dollar level is USD and the
    // growth rate PT. Both channels have to say so per row, since a client sees
    // only one of them.
    mockSvc.fetchData.mockResolvedValue({
      ...TWO_SERIES_RESULT,
      key: 'USA.NGDP_RPCH+NGDPD.*',
      seriesAttributes: { unit: 'USD', scale: '9', decimals: 3 },
      seriesAttributesByKey: {
        'USA.NGDPD.A': { unit: 'USD', scale: '9', decimals: 3 },
        'USA.NGDP_RPCH.A': { unit: 'PT', scale: '0', decimals: 3 },
      },
    });
    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH+NGDPD.*',
    });
    const structured = result.structuredContent as {
      series_metadata: Array<{ series_key: string; unit: string | null }>;
    };
    const text = (result.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n');

    expect(
      Object.fromEntries(structured.series_metadata.map((s) => [s.series_key, s.unit])),
    ).toEqual({ 'USA.NGDPD.A': 'USD', 'USA.NGDP_RPCH.A': 'PT' });
    expect(cellsByKey(text).get('USA.NGDPD.A')?.[0]).toBe('USD');
    expect(cellsByKey(text).get('USA.NGDP_RPCH.A')?.[0]).toBe('PT');
  });

  it('#15 lists one metadata entry per distinct series, not one per observation', async () => {
    const result = await twoSeriesResult();

    expect(result.observations).toHaveLength(4);
    expect(result.series_metadata).toHaveLength(2);
  });

  it('#15 leaves the single-series shape alone — no per-series list to read', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'FM', key: 'USA.NGDP_RPCH.A' });
    const result = await imfQueryDataset.handler(input, ctx);

    expect(result.series_metadata).toBeUndefined();
    expect(result.series_attributes).toEqual(MOCK_SERIES_ATTRS);
  });

  it('#15 stages each canvas row with its own series attributes, not the last series decoded', async () => {
    let staged: Array<Record<string, unknown>> = [];
    const registerTable = vi.fn(
      async (_tableName: string, rows: Array<Record<string, unknown>>) => {
        if (!_tableName.endsWith('_codes')) staged = rows;
        return { tableName: 'imf_multi', rowCount: rows.length, columns: [] };
      },
    );
    const mockInstance = { canvasId: 'canvas-multi', registerTable };
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
      acquire: vi.fn().mockResolvedValue(mockInstance),
    });
    mockSvc.fetchData.mockResolvedValue(TWO_SERIES_RESULT);

    await imfQueryDataset.handler(
      imfQueryDataset.input.parse({
        dataflow_id: 'WEO',
        key: 'USA.NGDP_RPCH+NGDPD.A',
        output_mode: 'canvas',
      }),
      createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors }),
    );

    // Every staged row must carry the scale of the series named in that row.
    for (const row of staged) {
      expect(row.scale).toBe(row.series_key === 'USA.NGDPD.A' ? '9' : '0');
    }
    expect(staged.filter((row) => row.series_key === 'USA.NGDPD.A')).toHaveLength(2);
  });

  it('#15 carries per-series metadata through a staged response too', async () => {
    const registerTable = vi.fn().mockResolvedValue({
      tableName: 'imf_multi',
      rowCount: TWO_SERIES_RESULT.observations.length,
      columns: [],
    });
    const mockInstance = { canvasId: 'canvas-multi', registerTable };
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
      acquire: vi.fn().mockResolvedValue(mockInstance),
    });
    mockSvc.fetchData.mockResolvedValue(TWO_SERIES_RESULT);

    const result = await imfQueryDataset.handler(
      imfQueryDataset.input.parse({
        dataflow_id: 'WEO',
        key: 'USA.NGDP_RPCH+NGDPD.A',
        output_mode: 'canvas',
      }),
      createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors }),
    );

    expect(result).toMatchObject({ staged: true, truncated: false });
    expect(result.observations).toHaveLength(4);
    expect(result.series_metadata?.map((series) => series.series_key)).toEqual([
      'USA.NGDPD.A',
      'USA.NGDP_RPCH.A',
    ]);
  });

  it('#15 renders each series’ own scale in content[], with the sentinel named', async () => {
    mockSvc.fetchData.mockResolvedValue(TWO_SERIES_RESULT);
    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH+NGDPD.A',
    });
    const text = (result.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n');

    expect(cellsByKey(text).get('USA.NGDPD.A')).toEqual([
      'US Dollar',
      'published in units of 10^9',
      '3',
    ]);
    expect(cellsByKey(text).get('USA.NGDP_RPCH.A')).toEqual(['—', 'published in units', '3']);
  });

  it('#15 renders every series of a 40-series key, grouped so the table stays short', async () => {
    // A `*` key resolves to hundreds of series; series sharing their attributes share a row.
    const many = Array.from({ length: 40 }, (_, i) => `C${String(i).padStart(3, '0')}.NGDPD.A`);
    mockSvc.fetchData.mockResolvedValue({
      ...TWO_SERIES_RESULT,
      observations: many.map((series_key) => ({
        series_key,
        time_period: '2020',
        value: 1,
        status: null,
      })),
      seriesAttributesByKey: Object.fromEntries(many.map((key) => [key, NGDPD_ATTRS])),
    });
    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: '*.NGDPD.A',
    });
    const structured = result.structuredContent as { series_metadata: unknown[] };
    const text = (result.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n');

    expect(structured.series_metadata).toHaveLength(40);
    expect(text).not.toMatch(/\d+ of 40 series shown/);
    // Every key once, beside the one combination all 40 share.
    expect([...cellsByKey(text).keys()]).toEqual(many);
    expect(attributeTable(text)?.rows).toHaveLength(1);
    expect(cellsByKey(text).get('C039.NGDPD.A')).toEqual([
      'US Dollar',
      'published in units of 10^9',
      '3',
    ]);
    expect(text).not.toContain('structuredContent');
    expect(text).not.toContain('canvas');
  });

  // -------------------------------------------------------------------------
  // #18: structuredContent and content[] carry the same series metadata
  // -------------------------------------------------------------------------

  it('#18 surfaces the same series attributes in both channels for a single series', async () => {
    const attrs = { unit: null, scale: '0', decimals: 0 };
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      seriesAttributes: attrs,
      seriesAttributesByKey: { 'USA.NGDP_RPCH.A': attrs },
    });
    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'FM',
      key: 'USA.NGDP_RPCH.A',
      start_period: '2020',
      end_period: '2024',
    });
    const structured = result.structuredContent as {
      series_attributes: { unit: string | null; scale: string | null; decimals: number | null };
    };
    const text = (result.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n');

    // structuredContent keeps the raw upstream sentinel …
    expect(structured.series_attributes).toEqual(attrs);
    // … and content[] states the same facts without printing a bare 0.
    const cells = seriesLineCells(text);
    expect(cells).toContain('published in units');
    expect(cells).toContain('0 decimals');
    expect(cells).not.toContain('0');
  });

  it('#18 surfaces per-series attributes in both channels for a multi-series query', async () => {
    mockSvc.fetchData.mockResolvedValue(TWO_SERIES_RESULT);
    const result = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH+NGDPD.A',
    });
    const structured = result.structuredContent as {
      series_metadata: Array<{ series_key: string; scale: string | null }>;
    };
    const text = (result.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n');

    for (const series of structured.series_metadata) {
      expect(text).toContain(series.series_key);
    }
    // Both scales reach the text channel named, as publication powers of ten.
    expect(text).toContain('published in units of 10^9');
    expect(text).toMatch(/\|\s*published in units\s*\|/);
  });

  // -------------------------------------------------------------------------
  // #31: an empty dataflow is not an uncovered code
  // -------------------------------------------------------------------------

  /** Drive the no_data path with a chosen pair of availability answers. */
  const noDataFor = async (
    keyed: Availability | null,
    dataflowWide: Availability | null,
    input: { dataflow_id: string; key: string },
  ) => {
    mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: [] });
    availabilityByScope(keyed, dataflowWide);
    // The DSDs differ in width across these dataflows (CPI has five dimensions,
    // EER three), and a key that fails the arity check never reaches no_data.
    const segments = input.key.split('.');
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dataflowId: input.dataflow_id,
      keyFormat: segments.map((_, i) => `DIM_${i + 1}`).join('.'),
      dimensions: segments.map((_, i) => ({
        id: `DIM_${i + 1}`,
        name: `Dimension ${i + 1}`,
        position: i,
        codelist: [],
      })),
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    return captureMcpError(() => imfQueryDataset.handler(imfQueryDataset.input.parse(input), ctx));
  };

  it('#31 says the dataflow itself is empty when no code anywhere has data', async () => {
    const err = await noDataFor(availability(0), availability(0), {
      dataflow_id: 'CPI_2026_MAY_VINTAGE',
      key: 'USA.CPI._T.IX.M',
    });

    expect(err.data?.reason).toBe('no_data');
    expect(err.message).toContain('publishes no series at all');
    // The caller's own code is not what is being blamed.
    expect(err.message).not.toContain("'USA' has 0 series");
  });

  it('#31 points recovery at a different dataflow, never at another code', async () => {
    const err = await noDataFor(availability(0), availability(0), {
      dataflow_id: 'CPI_2026_MAY_VINTAGE',
      key: 'USA.CPI._T.IX.M',
    });

    expect(recoveryHint(err)).toContain('imf_list_databases');
    // "Try a different code" is the loop with no exit — every code fails here.
    expect(recoveryHint(err)).not.toMatch(/different code/i);
  });

  it('#31 gives every code the same empty-dataflow answer', async () => {
    const first = await noDataFor(availability(0), availability(0), {
      dataflow_id: 'CPI_2026_MAY_VINTAGE',
      key: 'USA.CPI._T.IX.M',
    });
    const second = await noDataFor(availability(0), availability(0), {
      dataflow_id: 'CPI_2026_MAY_VINTAGE',
      key: 'GBR.CPI._T.IX.M',
    });

    expect(second.message).toBe(first.message);
    expect(recoveryHint(second)).toBe(recoveryHint(first));
  });

  it('#31 still blames the code when the dataflow does publish series', async () => {
    const err = await noDataFor(
      availability(0),
      availability(732, { COUNTRY: { count: 165, codes: ['USA', 'GBR', 'DEU'] } }),
      { dataflow_id: 'EER', key: 'TUR.REER_IX_RY2010_ACW_RCPI.M' },
    );

    expect(err.message).toContain("'TUR' has 0 series in 'EER'");
    expect(recoveryHint(err)).toMatch(/different code/i);
  });

  it('#31 names codes that do have data so the retry has somewhere to go', async () => {
    const err = await noDataFor(
      availability(0),
      availability(732, { COUNTRY: { count: 165, codes: ['USA', 'GBR', 'DEU'] } }),
      { dataflow_id: 'EER', key: 'TUR.REER_IX_RY2010_ACW_RCPI.M' },
    );

    expect(err.message).toContain('COUNTRY: 3 of 165 codes with data shown (USA, GBR, DEU)');
    expect(recoveryHint(err)).not.toContain('USA');
    expect(recoveryHint(err)).toContain('imf_get_database');
    expect(recoveryHint(err)).toContain('available_only=true');
  });

  it('#31 asks the dataflow-wide constraint only when the code probe came back empty', async () => {
    await noDataFor(
      availability(9, { INDICATOR: { count: 2, codes: ['A', 'B'] } }),
      availability(9),
      { dataflow_id: 'MFS_IR', key: 'TUR.MFS135.M' },
    );

    // series_count > 0 already identifies the failure as a wrong combination.
    const scopes = mockSvc.fetchAvailabilityConstraint.mock.calls.map((call) => call[1]);
    expect(scopes).toEqual(['TUR']);
  });

  it('#31 degrades to the code-scoped diagnosis when the dataflow-wide probe fails', async () => {
    const err = await noDataFor(availability(0), null, {
      dataflow_id: 'EER',
      key: 'TUR.REER_IX_RY2010_ACW_RCPI.M',
    });

    expect(err.message).toContain("'TUR' has 0 series in 'EER'");
    expect(err.message).not.toContain('publishes no series at all');
  });

  it('#55 sends both availability probes the resolved agency, id, and version', async () => {
    // GPT is published by IMF.SPR; a probe naming it by bare id 404s upstream.
    const gpt = { agencyId: 'IMF.SPR', id: 'GPT', version: '1.0.1' };
    mockSvc.findDataflow.mockResolvedValue({ ...gpt, name: 'IMF Global Policy Tracker' });

    const err = await noDataFor(
      availability(0),
      availability(821, { COUNTRY: { count: 2, codes: ['USA', 'GBR'] } }),
      { dataflow_id: 'GPT', key: 'TUR.POLICY.A' },
    );

    const probes = mockSvc.fetchAvailabilityConstraint.mock.calls.map(([ref, code]) => ({
      ref,
      code,
    }));
    expect(probes).toEqual([
      { ref: expect.objectContaining(gpt), code: 'TUR' },
      { ref: expect.objectContaining(gpt), code: '' },
    ]);
    // Both answers reach the diagnosis instead of degrading to the generic message.
    expect(err.message).toContain("'TUR' has 0 series in 'GPT'");
    expect(err.message).toContain('USA, GBR');
  });

  it('#24 keeps the dataflow_list_unavailable reason instead of relabeling it structure_unavailable', async () => {
    mockSvc.findDataflow.mockRejectedValue(dataflowListUnavailable());
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'USA.NGDP_RPCH.A' });

    const err = await captureMcpError(() => imfQueryDataset.handler(input, ctx));

    expect(err.data?.reason).toBe('dataflow_list_unavailable');
    expect(JSON.stringify({ message: err.message, data: err.data })).not.toContain('/structure/');
  });

  it('keeps dataflow_list_unavailable from the structure lookup instead of relabeling it structure_unavailable', async () => {
    mockSvc.fetchDataflowStructure.mockRejectedValue(dataflowListUnavailable());
    const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
    const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'USA.NGDP_RPCH.A' });

    const err = await captureMcpError(() => imfQueryDataset.handler(input, ctx));

    expect(err.data?.reason).toBe('dataflow_list_unavailable');
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(recoveryHint(err)).toContain('Retry');
    expect(mockSvc.fetchData).not.toHaveBeenCalled();
  });

  it('declares structure_unavailable retryable, as its recovery says, and fails with it', async () => {
    const entry = imfQueryDataset.errors?.find((e) => e.reason === 'structure_unavailable');
    expect(entry).toMatchObject({ retryable: true });
    expect(entry?.recovery).toMatch(/retry/i);

    mockSvc.fetchDataflowStructure.mockRejectedValue(new Error('connection reset'));
    const response = await runToolContract(imfQueryDataset, {
      dataflow_id: 'WEO',
      key: 'USA.NGDP_RPCH.A',
    });

    expect(contractError(response)).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'structure_unavailable', retryable: true },
    });
  });

  describe('caller cancellation', () => {
    /** A service read that the caller cancels while it runs. */
    const cancelledRead = (caller: AbortController) => () => {
      caller.abort();
      return Promise.reject(
        new McpError(JsonRpcErrorCode.RequestCancelled, 'Request was cancelled.'),
      );
    };
    const cancellable = (caller: AbortController) =>
      createMockContext({
        tenantId: 'test',
        errors: imfQueryDataset.errors,
        signal: caller.signal,
      });

    it('keeps a cancelled structure read as RequestCancelled, never structure_unavailable', async () => {
      const caller = new AbortController();
      mockSvc.fetchDataflowStructure.mockImplementation(cancelledRead(caller));
      const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'USA.NGDP_RPCH.A' });

      const err = await captureMcpError(() => imfQueryDataset.handler(input, cancellable(caller)));

      expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(err.data?.reason).toBeUndefined();
      expect(mockSvc.fetchData).not.toHaveBeenCalled();
    });

    it('keeps a cancelled availability lookup on the no-data path as RequestCancelled, never no_data', async () => {
      const caller = new AbortController();
      mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: [] });
      mockSvc.fetchAvailabilityConstraint.mockImplementation(cancelledRead(caller));
      const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'ZZZ.NGDP_RPCH.A' });

      const err = await captureMcpError(() => imfQueryDataset.handler(input, cancellable(caller)));

      expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(err.data?.reason).toBeUndefined();
      expect(mockSvc.fetchAvailabilityConstraint).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // #52: keys normalize to codelist spellings; unknown codes fail before the fetch
  // -------------------------------------------------------------------------

  describe('#52 key normalization and the codelist check', () => {
    /**
     * WEO's key shape with populated codelists, in live codelist order where it
     * matters: NGDP_RPCHMK precedes NGDP_RPCH. Seven NGDP* codes let a prefix
     * overflow the five-suggestion cap.
     */
    const WEO_CODED_STRUCTURE = {
      ...MOCK_STRUCTURE,
      dimensions: [
        {
          id: 'COUNTRY',
          name: 'Country',
          position: 0,
          codelist: [
            { id: 'USA', name: 'United States' },
            { id: 'GBR', name: 'United Kingdom' },
            { id: 'DEU', name: 'Germany' },
            { id: 'TUR', name: 'Türkiye' },
          ],
        },
        {
          id: 'INDICATOR',
          name: 'Indicator',
          position: 1,
          codelist: [
            { id: 'NGDP_RPCHMK', name: 'GDP, constant market prices, percent change' },
            { id: 'NGDP_RPCH', name: 'GDP, constant prices, percent change' },
            { id: 'NGDPD', name: 'GDP, current prices, US dollars' },
            { id: 'NGDP_D', name: 'GDP deflator' },
            { id: 'NGDP_R', name: 'GDP, constant prices, domestic currency' },
            { id: 'NGDPPC', name: 'GDP per capita, current prices' },
            { id: 'NGDP', name: 'GDP, current prices, domestic currency' },
          ],
        },
        {
          id: 'FREQUENCY',
          name: 'Frequency',
          position: 2,
          codelist: [
            { id: 'A', name: 'Annual' },
            { id: 'Q', name: 'Quarterly' },
            { id: 'M', name: 'Monthly' },
          ],
        },
      ],
    };

    const contractRecovery = (reason: string) =>
      imfQueryDataset.errors?.find((entry) => entry.reason === reason)?.recovery ?? '';

    const contentText = (response: Awaited<ReturnType<typeof runToolContract>>) =>
      (response.content as Array<{ text?: string }>).map((block) => block.text ?? '').join('\n');

    const query = (key: string, extra: Record<string, unknown> = {}) =>
      runToolContract(imfQueryDataset, { dataflow_id: 'WEO', key, ...extra });

    /** The key each fetchData call sent upstream (argument 4). */
    const fetchedKeys = () => mockSvc.fetchData.mock.calls.map((call) => call[3]);

    beforeEach(() => {
      mockSvc.fetchDataflowStructure.mockResolvedValue(WEO_CODED_STRUCTURE);
    });

    it('#100 suggests only listed IMF counterparts and keeps listed aliases valid', async () => {
      const aliases = [
        ['wld', 'G001'],
        ['World', 'G001'],
        ['EMU', 'G163'],
        ['ea', 'G163'],
        ['EU', 'G998'],
        ['euu', 'G998'],
        ['g7', 'G119'],
        ['G20', 'G120'],
        ['XKX', 'KOS'],
        ['xK', 'KOS'],
        ['PSE', 'WBG'],
        ['ps', 'WBG'],
      ] as const;
      const setCountries = (ids: string) =>
        mockSvc.fetchDataflowStructure.mockResolvedValue({
          ...WEO_CODED_STRUCTURE,
          dimensions: [
            {
              ...WEO_CODED_STRUCTURE.dimensions[0],
              codelist: ids.split(' ').map((id) => ({ id, name: id })),
            },
            ...WEO_CODED_STRUCTURE.dimensions.slice(1),
          ],
        });
      setCountries('G001 G163 EUR G998 G119 G200 G120 KOS WBG PSX');
      const response = await query(`${aliases.map(([code]) => code).join('+')}+eur.NGDP_RPCH.A`);
      expect(contractError(response).data).toMatchObject({
        reason: 'invalid_key_code',
        invalidCodes: aliases.map(([code, target]) => ({ code, suggestions: [target] })),
      });
      for (const [code, target] of aliases) {
        expect(contentText(response)).toContain(
          `'\`${code}\`' — nearest COUNTRY codes: \`${target}\``,
        );
      }
      setCountries('PS XK EUR G200');
      expect(contractError(await query('ps+xk+PSE+EU+G20.NGDP_RPCH.A')).data).toMatchObject({
        invalidCodes: [
          { code: 'PSE', suggestions: ['PS'] },
          { code: 'EU', suggestions: ['EUR'] },
          { code: 'G20', suggestions: ['G200'] },
        ],
      });
      expect(fetchedKeys()).toEqual([]);
    });

    it('#101 renders the normalized wildcard key, scope, coverage and dates once', async () => {
      mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: [] });
      mockSvc.fetchAvailabilityConstraint.mockResolvedValue({
        series_count: 20,
        available_codes: { INDICATOR: { count: 25, codes: ['NGDPD', 'NGDP'] } },
        time_period_start: '1980-01-01',
        time_period_end: '2031-12-31',
      });
      const response = await query(' usa . * .a');
      const text = contentText(response);
      expect(contractError(response).data).toMatchObject({
        reason: 'no_data',
        key: 'USA.*.A',
        recovery: { hint: expect.stringContaining('USA.*.*') },
      });
      for (const literal of [
        '`USA.*.A`',
        '`USA.*.*`',
        '2 of 25 codes with data shown',
        '1980-01-01',
        '2031-12-31',
      ]) {
        expect(text.split(literal)).toHaveLength(2);
      }
      expect(text).not.toContain('\\*');
      mockSvc.fetchData.mockResolvedValue(MOCK_QUERY_RESULT);
      const range = await query('usa.*.a', { end_period: '1950' });
      expect(contractError(range).data).toMatchObject({
        reason: 'no_data_in_range',
        key: 'USA.*.A',
      });
      expect(contentText(range).split('`USA.*.A`')).toHaveLength(2);
      expect(contentText(range)).not.toContain('\\*');
    });

    it('sends an existing position list to the data endpoint as one key', async () => {
      await query('USA+GBR.NGDP_RPCH.A');
      expect(fetchedKeys()).toEqual(['USA+GBR.NGDP_RPCH.A']);
    });

    it('queries whole series keys as one exact grid and names the canonical key on both surfaces', async () => {
      const response = await query(
        'usa.NGDP_RPCH.A+GBR.NGDP_D.A+GBR.NGDP_RPCH.A+USA.NGDP_D.A+USA.NGDP_D.A',
      );
      const folded = 'USA+GBR.NGDP_RPCH+NGDP_D.A';
      expect(fetchedKeys()).toEqual([folded]);
      expect(response.structuredContent).toMatchObject({
        key: folded,
        notice: expect.stringContaining(folded),
      });
      expect(unescapeMarkdown(contentText(response))).toContain(folded);
    });

    it('folds whole keys differing at one position', async () => {
      await query('USA.NGDP_RPCH.A+USA.NGDP_D.A');
      expect(fetchedKeys()).toEqual(['USA.NGDP_RPCH+NGDP_D.A']);
    });

    it('rejects an incomplete grid without querying the additional combinations', async () => {
      const response = await query('USA.NGDP_RPCH.A+GBR.NGDP_D.A');
      const error = contractError(response);
      expect(error.data?.reason).toBe('key_dimension_mismatch');
      expect(error.message).toContain('2 additional');
      expect(error.data?.recovery).toEqual({ hint: expect.stringContaining('separate') });
      expect(unescapeMarkdown(contentText(response))).toContain('2 additional');
      expect(fetchedKeys()).toEqual([]);
    });

    it('rejects an ISO-2 country as invalid_key_code suggesting its ISO-3 code, with no data request', async () => {
      for (const [iso2, iso3] of [
        ['US', 'USA'],
        ['GB', 'GBR'],
        ['UK', 'GBR'],
        ['DE', 'DEU'],
      ] as const) {
        const response = await query(`${iso2}.NGDP_RPCH.A`);
        const error = contractError(response);
        const text = contentText(response);

        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data).toMatchObject({
          reason: 'invalid_key_code',
          key: `${iso2}.NGDP_RPCH.A`,
          keyFormat: 'COUNTRY.INDICATOR.FREQUENCY',
          invalidCodes: [{ position: 1, dimension: 'COUNTRY', code: iso2, suggestions: [iso3] }],
        });
        expect(error.message).toContain(
          `position 1 (COUNTRY) '${iso2}' — nearest COUNTRY codes: ${iso3}`,
        );
        // The codes render as code spans, as the caller sends them back.
        expect(text).toContain(
          `position 1 (COUNTRY) '\`${iso2}\`' — nearest COUNTRY codes: \`${iso3}\``,
        );
        // The declared recovery reaches both surfaces without being forwarded by hand.
        expect(error.data?.recovery).toEqual({ hint: contractRecovery('invalid_key_code') });
        expect(text).toContain(contractRecovery('invalid_key_code'));
      }
      expect(mockSvc.fetchData).not.toHaveBeenCalled();
      expect(mockSvc.fetchAvailabilityConstraint).not.toHaveBeenCalled();
    });

    it('#93 suggests only the listed ISO-2 counterpart of an ISO-3 code on a two-letter dimension', async () => {
      // NA_MAIN's REF_AREA carries ISO-2 codes beside regional ones, in codelist order.
      const areas = 'AD AE AS AT AU BR CH CN GB GB1 GB2 HN KR SA UA US US1 US2 W2'.split(' ');
      mockSvc.fetchDataflowStructure.mockResolvedValue({
        ...WEO_CODED_STRUCTURE,
        dimensions: [
          {
            id: 'REF_AREA',
            name: 'Area',
            position: 0,
            codelist: areas.map((id) => ({ id, name: id })),
          },
          ...WEO_CODED_STRUCTURE.dimensions.slice(1),
        ],
      });
      const suggestions = async (codes: string) => {
        const error = contractError(await query(`${codes}.NGDP_RPCH.A`));
        expect(error.data?.reason).toBe('invalid_key_code');
        return (
          error.data?.invalidCodes as Array<{ code: string; suggestions: string[] }> | undefined
        )?.map(({ code, suggestions: near }) => [code, near]);
      };

      expect(await suggestions('USA+CHN+AUS+AUT+UKR+GBR+usa')).toEqual([
        ['USA', ['US']],
        ['CHN', ['CN']],
        ['AUS', ['AU']],
        ['AUT', ['AT']],
        ['UKR', ['UA']],
        ['GBR', ['GB']],
        ['usa', ['US']],
      ]);
      // FRA's counterpart FR is not listed, and XUS is no ISO code: spelling decides.
      expect(await suggestions('FRA')).toEqual([['FRA', []]]);
      expect(await suggestions('XUS')).toEqual([['XUS', ['US']]]);
      expect(mockSvc.fetchData).not.toHaveBeenCalled();
    });

    it('suggests codes sharing the prefix in codelist order for a truncated indicator', async () => {
      const response = await query('USA.NGDP_RPC.A');
      const error = contractError(response);

      expect(error.data?.invalidCodes).toEqual([
        {
          position: 2,
          dimension: 'INDICATOR',
          code: 'NGDP_RPC',
          suggestions: ['NGDP_RPCHMK', 'NGDP_RPCH'],
        },
      ]);
      // NGDP_RPC and NGDP_RPCH each render once whole, never inside the longer code.
      expect(contentText(response)).toContain(
        "position 2 (INDICATOR) '`NGDP_RPC`' — nearest INDICATOR codes: `NGDP_RPCHMK`, `NGDP_RPCH`",
      );
    });

    it('caps suggestions at five, falls back to codes one edit away, and says when nothing is close', async () => {
      const suggestionsFor = async (key: string) => {
        const { data } = contractError(await query(key));
        return (data?.invalidCodes as Array<{ suggestions: string[] }> | undefined)?.[0]
          ?.suggestions;
      };

      // Seven indicator codes start with NGD; the first five in codelist order are named.
      expect(await suggestionsFor('USA.ngd.A')).toEqual([
        'NGDP_RPCHMK',
        'NGDP_RPCH',
        'NGDPD',
        'NGDP_D',
        'NGDP_R',
      ]);
      // No code starts with these — one substitution, deletion, or insertion away.
      expect(await suggestionsFor('USB.NGDP_RPCH.A')).toEqual(['USA']);
      expect(await suggestionsFor('GBRR.NGDP_RPCH.A')).toEqual(['GBR']);
      expect(await suggestionsFor('UA.NGDP_RPCH.A')).toEqual(['USA']);
      expect(await suggestionsFor('USA.ngdp_rpcx.A')).toEqual(['NGDP_RPCH']);

      const far = await query('ZZZZZ.NGDP_RPCH.A');
      expect(contractError(far).data?.invalidCodes).toEqual([
        { position: 1, dimension: 'COUNTRY', code: 'ZZZZZ', suggestions: [] },
      ]);
      expect(contentText(far)).toContain(
        "position 1 (COUNTRY) '`ZZZZZ`' — no close match; page the COUNTRY codes with imf_get_database",
      );
    });

    it('reports every failing position and the dimension a misplaced code belongs to', async () => {
      const response = await query('NGDP_RPCH.USA.A');
      const error = contractError(response);
      const text = contentText(response);

      expect(error.data?.invalidCodes).toEqual([
        {
          position: 1,
          dimension: 'COUNTRY',
          code: 'NGDP_RPCH',
          suggestions: [],
          belongsTo: 'INDICATOR',
        },
        { position: 2, dimension: 'INDICATOR', code: 'USA', suggestions: [], belongsTo: 'COUNTRY' },
      ]);
      expect(text).toContain(
        "position 1 (COUNTRY) '`NGDP_RPCH`' — belongs to INDICATOR, not COUNTRY",
      );
      expect(text).toContain("position 2 (INDICATOR) '`USA`' — belongs to COUNTRY, not INDICATOR");
    });

    it('checks every + member at every position and reports only the members that fail', async () => {
      const response = await query('USA+GB.NGDP_RPCH+NGDP_RPC.a');
      const error = contractError(response);

      expect(error.data?.invalidCodes).toEqual([
        { position: 1, dimension: 'COUNTRY', code: 'GB', suggestions: ['GBR'] },
        {
          position: 2,
          dimension: 'INDICATOR',
          code: 'NGDP_RPC',
          suggestions: ['NGDP_RPCHMK', 'NGDP_RPCH'],
        },
      ]);
      expect(mockSvc.fetchData).not.toHaveBeenCalled();
    });

    it('resolves codes case-insensitively and trims whitespace, querying and echoing the canonical key', async () => {
      for (const key of [
        'usa.ngdp_rpch.a',
        'Usa.Ngdp_Rpch.a',
        ' USA.NGDP_RPCH.A ',
        '\tusa . ngdp_rpch . A\n',
      ]) {
        const response = await query(key);
        const structured = response.structuredContent as {
          key: string;
          observations: unknown[];
        };

        expect(response.isError).toBeFalsy();
        expect(structured.key).toBe('USA.NGDP_RPCH.A');
        expect(structured.observations).toEqual(MOCK_OBSERVATIONS);
        expect(contentText(response)).toContain('## IMF Data: WEO — `USA.NGDP_RPCH.A`');
      }
      expect(fetchedKeys()).toEqual(Array(4).fill('USA.NGDP_RPCH.A'));
    });

    it('trims and resolves each + member', async () => {
      const response = await query('usa + gbr.ngdp_rpch+ngdpd.a');

      expect(fetchedKeys()).toEqual(['USA+GBR.NGDP_RPCH+NGDPD.A']);
      expect((response.structuredContent as { key: string }).key).toBe('USA+GBR.NGDP_RPCH+NGDPD.A');
    });

    it('rejects * inside a + list as wildcard_in_code_list naming the position, with no data request', async () => {
      const response = await query('USA+*.NGDP_RPCH.A');
      const error = contractError(response);
      const text = unescapeMarkdown(contentText(response));

      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data).toMatchObject({
        reason: 'wildcard_in_code_list',
        key: 'USA+*.NGDP_RPCH.A',
        positions: [1],
        keyFormat: 'COUNTRY.INDICATOR.FREQUENCY',
      });
      expect(text).toContain('position 1 (COUNTRY)');
      expect(error.data?.recovery).toEqual({ hint: contractRecovery('wildcard_in_code_list') });
      // The * a caller sends back renders as a code span rather than the escape \*.
      expect(text).toContain(
        'Use `*` alone at that position to match every code there, or list the wanted codes joined with +.',
      );
      expect(mockSvc.fetchData).not.toHaveBeenCalled();

      const both = contractError(await query(' * + usa .NGDP_RPCH+*.A'));
      expect(both.data).toMatchObject({ reason: 'wildcard_in_code_list', positions: [1, 2] });
      expect(both.message).toContain('position 1 (COUNTRY), 2 (INDICATOR)');
    });

    it('runs the checks in order: segment count, empty segment, * in a list, then codes', async () => {
      expect(contractError(await query('US.NGDP_RPCH')).data?.reason).toBe(
        'key_dimension_mismatch',
      );
      expect(contractError(await query('US..A')).data?.reason).toBe('empty_key_segment');
      expect(contractError(await query('US+*..A')).data?.reason).toBe('empty_key_segment');
      expect(contractError(await query('US+*.NGDP_RPCH.A')).data?.reason).toBe(
        'wildcard_in_code_list',
      );
      expect(mockSvc.fetchData).not.toHaveBeenCalled();
    });

    it('keeps wildcards, + lists, and blank positions behaving as before, and drops an empty + member', async () => {
      for (const [key, queried] of [
        ['*.NGDP_RPCH.A', '*.NGDP_RPCH.A'],
        ['USA+GBR.NGDP_RPCH.A', 'USA+GBR.NGDP_RPCH.A'],
        ['USA.NGDP_RPCH+NGDPD.A', 'USA.NGDP_RPCH+NGDPD.A'],
        ['USA+.NGDP_RPCH.A', 'USA.NGDP_RPCH.A'],
      ] as const) {
        const response = await query(key);
        expect(response.isError).toBeFalsy();
        expect((response.structuredContent as { key: string }).key).toBe(queried);
      }
      expect(fetchedKeys()).toEqual([
        '*.NGDP_RPCH.A',
        'USA+GBR.NGDP_RPCH.A',
        'USA.NGDP_RPCH+NGDPD.A',
        'USA.NGDP_RPCH.A',
      ]);

      const blank = contractError(await query('USA..A'));
      expect(blank.data).toMatchObject({ reason: 'empty_key_segment', emptyPositions: [2] });
    });

    it('leaves a position unchecked when its codelist resolved empty', async () => {
      mockSvc.fetchDataflowStructure.mockResolvedValue({
        ...WEO_CODED_STRUCTURE,
        dimensions: WEO_CODED_STRUCTURE.dimensions.map((dimension) =>
          dimension.id === 'FREQUENCY' ? { ...dimension, codelist: [] } : dimension,
        ),
      });

      const response = await query('usa.ngdp_rpch.x');

      expect(response.isError).toBeFalsy();
      expect(fetchedKeys()).toEqual(['USA.NGDP_RPCH.x']);
    });

    it('resolves dataflow_id case-insensitively and uses the catalog spelling downstream and in every echo', async () => {
      // Echoes its argument, as the pre-#52 service did.
      mockSvc.fetchDataflowStructure.mockImplementation((dataflowId: string) =>
        Promise.resolve({ ...WEO_CODED_STRUCTURE, dataflowId }),
      );
      const registerTable = vi.fn().mockResolvedValue({
        tableName: 'imf_weo',
        rowCount: MOCK_OBSERVATIONS.length,
        columns: [],
      });
      const acquire = vi.fn().mockResolvedValue({ canvasId: 'canvas-weo', registerTable });
      (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({ acquire });

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'weo',
        key: 'usa.ngdp_rpch.a',
        output_mode: 'canvas',
      });
      const structured = response.structuredContent as { dataflow_id: string; key: string };

      expect(mockSvc.fetchDataflowStructure).toHaveBeenCalledWith(
        'WEO',
        'IMF.RES',
        '9.0.0',
        expect.anything(),
      );
      expect(mockSvc.fetchData).toHaveBeenCalledWith(
        'IMF.RES',
        'WEO',
        '9.0.0',
        'USA.NGDP_RPCH.A',
        undefined,
        undefined,
        expect.anything(),
        expect.anything(),
        undefined,
        false,
        expect.objectContaining({ dataflowId: 'WEO' }),
        false,
      );
      expect(structured).toMatchObject({ dataflow_id: 'WEO', key: 'USA.NGDP_RPCH.A' });
      expect(contentText(response)).toContain('## IMF Data: WEO — `USA.NGDP_RPCH.A`');
      const rows = registerTable.mock.calls[0]?.[1] as Array<{ dataflow_id: string }>;
      expect(rows.map((row) => row.dataflow_id)).toEqual(Array(3).fill('WEO'));
    });

    it('diagnoses a valid uncovered code through the availability probes with its canonical spelling', async () => {
      mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: [] });
      mockSvc.fetchAvailabilityConstraint.mockImplementation((_flow: unknown, code: string) =>
        Promise.resolve({
          series_count: code === '' ? 500 : 0,
          available_codes: code === '' ? { COUNTRY: { count: 2, codes: ['USA', 'GBR'] } } : {},
          time_period_start: null,
          time_period_end: null,
        }),
      );

      const response = await query('tur.ngdp_rpch.a');
      const error = contractError(response);

      expect(error.data).toMatchObject({ reason: 'no_data', key: 'TUR.NGDP_RPCH.A' });
      expect(error.message).toContain("'TUR' has 0 series in 'WEO'");
      expect(error.message).toContain('USA, GBR');
      expect(mockSvc.fetchAvailabilityConstraint.mock.calls.map((call) => call[1])).toEqual([
        'TUR',
        '',
      ]);
    });

    it('keeps the empty-dataflow diagnosis for a valid code when the dataflow publishes nothing', async () => {
      mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: [] });
      mockSvc.fetchAvailabilityConstraint.mockResolvedValue({
        series_count: 0,
        available_codes: {},
        time_period_start: null,
        time_period_end: null,
      });

      const error = contractError(await query('TUR.NGDP_RPCH.A'));

      expect(error.data?.reason).toBe('no_data');
      expect(error.message).toContain("Dataflow 'WEO' publishes no series at all");
    });

    it('declares both new reasons as warning-severity ValidationErrors with actionable recovery', () => {
      for (const reason of ['invalid_key_code', 'wildcard_in_code_list']) {
        const entry = imfQueryDataset.errors?.find((e) => e.reason === reason);
        expect(entry).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          severity: 'warning',
        });
        expect(entry?.recovery.split(/\s+/).length).toBeGreaterThanOrEqual(5);
      }
    });

    describe('key errors quote the values a caller sends back as code spans', () => {
      /**
       * A CPI-shaped key whose codelists hold `_T`, which escaping renders
       * `\_T`. The FREQ_ dimension id stands for text an error quotes that the
       * caller does not send back: it keeps its escape.
       */
      const CPI_CODED_STRUCTURE = {
        ...MOCK_STRUCTURE,
        dataflowId: 'CPI',
        keyFormat: 'COUNTRY.INDEX_TYPE.COICOP_1999.TYPE_OF_TRANSFORMATION.FREQ_',
        dimensions: [
          { id: 'COUNTRY', codes: ['USA', 'GBR'] },
          { id: 'INDEX_TYPE', codes: ['CPI'] },
          { id: 'COICOP_1999', codes: ['_T', 'CP01'] },
          { id: 'TYPE_OF_TRANSFORMATION', codes: ['IX', 'YOY_PCH_PA_PT'] },
          { id: 'FREQ_', codes: ['M', 'A'] },
        ].map(({ id, codes }, position) => ({
          id,
          name: id,
          position,
          codelist: codes.map((code) => ({ id: code, name: code })),
        })),
      };

      const KEY_FORMAT_ESCAPED = 'COUNTRY.INDEX_TYPE.COICOP_1999.TYPE_OF_TRANSFORMATION.FREQ\\_';

      it.each([
        [
          'USA.CPI.T+CP*1.IX.M',
          'invalid_key_code',
          "Key 'USA.CPI.T+CP*1.IX.M' uses 2 code(s) not in the codelist for their position: position 3 (COICOP_1999) 'T' — nearest COICOP_1999 codes: _T; position 3 (COICOP_1999) 'CP*1' — nearest COICOP_1999 codes: CP01. Key format: COUNTRY.INDEX_TYPE.COICOP_1999.TYPE_OF_TRANSFORMATION.FREQ_",
          `Error: Key '\`USA.CPI.T+CP*1.IX.M\`' uses 2 code(s) not in the codelist for their position: position 3 (COICOP_1999) '\`T\`' — nearest COICOP_1999 codes: \`_T\`; position 3 (COICOP_1999) '\`CP*1\`' — nearest COICOP_1999 codes: \`CP01\`. Key format: ${KEY_FORMAT_ESCAPED}`,
          "Recovery: Replace each named code with one from its dimension's codelist — a suggested code, or one found with imf_get_database using dimension_id and codelist_filter.",
        ],
        [
          'USA+*.CPI._T.IX.M',
          'wildcard_in_code_list',
          "Key 'USA+*.CPI._T.IX.M' combines * with other codes at position 1 (COUNTRY). The portal ignores * inside a + list and returns only the listed codes — use * alone to match every code there, or list the codes. Key format: COUNTRY.INDEX_TYPE.COICOP_1999.TYPE_OF_TRANSFORMATION.FREQ_",
          `Error: Key '\`USA+*.CPI._T.IX.M\`' combines \`*\` with other codes at position 1 (COUNTRY). The portal ignores \`*\` inside a + list and returns only the listed codes — use \`*\` alone to match every code there, or list the codes. Key format: ${KEY_FORMAT_ESCAPED}`,
          'Recovery: Use `*` alone at that position to match every code there, or list the wanted codes joined with +.',
        ],
        [
          '*.CPI..IX.M',
          'empty_key_segment',
          "Key '*.CPI..IX.M' leaves position 3 (COICOP_1999) empty. An empty position matches no series — use * to match every code there. Key format: COUNTRY.INDEX_TYPE.COICOP_1999.TYPE_OF_TRANSFORMATION.FREQ_",
          `Error: Key '\`*.CPI..IX.M\`' leaves position 3 (COICOP_1999) empty. An empty position matches no series — use \`*\` to match every code there. Key format: ${KEY_FORMAT_ESCAPED}`,
          'Recovery: Put `*` at that position to match every code there, or a code from imf_get_database to pin it.',
        ],
      ])(
        'renders %j as %s with the key, codes, and * as code spans and the rest escaped',
        async (key, reason, message, errorLine, recoveryLine) => {
          mockSvc.fetchDataflowStructure.mockResolvedValue(CPI_CODED_STRUCTURE);

          const response = await query(key);
          const error = contractError(response);
          const [renderedError, renderedRecovery] = contentText(response).split('\n\n');

          expect(error.data?.reason).toBe(reason);
          // structuredContent keeps the raw message; only content[] changes.
          expect(error.message).toBe(message);
          expect(renderedError).toBe(errorLine);
          expect(renderedRecovery).toBe(recoveryLine);
          for (const escaped of ['\\*', '\\_T', '\\`']) {
            expect(contentText(response)).not.toContain(escaped);
          }
          expect(mockSvc.fetchData).not.toHaveBeenCalled();
        },
      );

      /** `a+aa+aaa+…`, about `n` characters: each member a literal the next one starts with. */
      const prefixes = (n: number) => {
        const members: string[] = [];
        for (let k = 1, length = 0; length < n; k++) {
          members.push('a'.repeat(k));
          length += k + 1;
        }
        return members.join('+');
      };

      it('renders those code spans in time linear in the key length', { timeout: 0 }, async () => {
        /** Thread CPU microseconds one invalid_key_code call on `key` spends. */
        const cpuMicros = async (key: string) => {
          const start = process.threadCpuUsage();
          const response = await query(key);
          const spent = process.threadCpuUsage(start);
          expect(contractError(response).data?.reason).toBe('invalid_key_code');
          return spent.user + spent.system;
        };
        /**
         * The least growth from `from` to `size` over three paired runs, each
         * timing the baseline beside the larger size, and the least time the
         * larger size took.
         */
        const growth = async (make: (n: number) => string, from: number, size: number) => {
          let ratio = Number.POSITIVE_INFINITY;
          let micros = Number.POSITIVE_INFINITY;
          for (let run = 0; run < 3; run++) {
            const small = await cpuMicros(make(from));
            const large = await cpuMicros(make(size));
            ratio = Math.min(ratio, large / Math.max(small, 1));
            micros = Math.min(micros, large);
          }
          return { ratio, micros };
        };
        /**
         * A digit run spans 5k → 320k (64×); the shapes that put a Markdown
         * opener or a break on most characters span 1k → 64k (64×), below
         * Bun's regex slow-mode switch near 80k.
         */
        const shapes: Array<[name: string, make: (n: number) => string, from: number]> = [
          ['digit run', (n) => `${'7'.repeat(n)}.NGDP_RPCH.A`, 5_000],
          ['backtick run, no closer', (n) => `${'`'.repeat(n)}.NGDP_RPCH.A`, 1_000],
          ['nested openers', (n) => `${'<a'.repeat(n / 2)}.NGDP_RPCH.A`, 1_000],
          ['overlapping prefixes', (n) => `${prefixes(n)}.NGDP_RPCH.A`, 1_000],
          [
            'one long line ending in a break',
            (n) => `${'§1 x'.repeat(n / 4)}\ny.NGDP_RPCH.A`,
            1_000,
          ],
          ['breaks throughout', (n) => `x${'  \r\n'.repeat(n / 4)}x.NGDP_RPCH.A`, 1_000],
        ];
        for (const [name, make, from] of shapes) {
          // Doubling, with the bound checked at each size before the next is run.
          for (let size = from * 2; size <= from * 64; size *= 2) {
            const { ratio, micros } = await growth(make, from, size);
            expect(ratio, `${name} at ${size}`).toBeLessThan(256);
            expect(micros, `${name} at ${size}`).toBeLessThan(2_000_000);
          }
        }
      });
    });

    describe('#63/#69 empty and duplicate + members', () => {
      const noticeOf = (response: Awaited<ReturnType<typeof runToolContract>>) =>
        (response.structuredContent as { notice?: string }).notice;

      it('carries no notice for a key with no empty or duplicate + member', async () => {
        for (const key of [
          'USA+GBR.NGDP_RPCH.A',
          '*.NGDP_RPCH.A',
          ' usa + gbr . ngdp_rpch . a ',
          'USA.NGDP_RPCH+NGDPD.A',
        ]) {
          const response = await query(key);
          expect(response.isError).toBeFalsy();
          expect(response.structuredContent).not.toHaveProperty('notice');
        }
        expect(fetchedKeys()).toEqual([
          'USA+GBR.NGDP_RPCH.A',
          '*.NGDP_RPCH.A',
          'USA+GBR.NGDP_RPCH.A',
          'USA.NGDP_RPCH+NGDPD.A',
        ]);
        expect(contractError(await query('USA..A')).data).toMatchObject({
          reason: 'empty_key_segment',
          emptyPositions: [2],
        });
      });

      it.each([
        ['USA+.NGDP_RPCH.A', 'USA.NGDP_RPCH.A', 'position 1 (COUNTRY)', 'empty'],
        ['+USA.NGDP_RPCH.A', 'USA.NGDP_RPCH.A', 'position 1 (COUNTRY)', 'empty'],
        ['USA+ .NGDP_RPCH.A', 'USA.NGDP_RPCH.A', 'position 1 (COUNTRY)', 'empty'],
        ['USA.NGDP_RPCH+.A', 'USA.NGDP_RPCH.A', 'position 2 (INDICATOR)', 'empty'],
        ['USA.NGDP_RPCH.A+', 'USA.NGDP_RPCH.A', 'position 3 (FREQUENCY)', 'empty'],
        ['USA++GBR.NGDP_RPCH.A', 'USA+GBR.NGDP_RPCH.A', 'position 1 (COUNTRY)', 'empty'],
        ['*+.NGDP_RPCH.A', '*.NGDP_RPCH.A', 'position 1 (COUNTRY)', 'empty'],
        ['USA+USA+GBR.NGDP_RPCH.A', 'USA+GBR.NGDP_RPCH.A', 'position 1 (COUNTRY)', 'duplicate'],
        ['usa+USA.NGDP_RPCH.A', 'USA.NGDP_RPCH.A', 'position 1 (COUNTRY)', 'duplicate'],
        ['USA.NGDPD+ngdpd+NGDPD.A', 'USA.NGDPD.A', 'position 2 (INDICATOR)', 'duplicate'],
      ])(
        'queries %j as %j, with a notice naming %s and the %s member',
        async (key, queried, position, kind) => {
          const response = await query(key);
          const notice = noticeOf(response) ?? '';
          const text = contentText(response);

          expect(response.isError).toBeFalsy();
          expect(fetchedKeys()).toEqual([queried]);
          expect((response.structuredContent as { key: string }).key).toBe(queried);
          expect(text).toContain(`## IMF Data: WEO — \`${queried}\``);
          expect(notice).toContain(position);
          expect(notice).toContain(kind);
          expect(notice).toContain(queried);
          expect(text).toContain(notice);
        },
      );

      it('names every position that lost a member in one notice', async () => {
        const notice = noticeOf(await query('USA++GBR.NGDP_RPCH+NGDP_RPCH.A+')) ?? '';

        expect(fetchedKeys()).toEqual(['USA+GBR.NGDP_RPCH.A']);
        for (const position of [
          'position 1 (COUNTRY)',
          'position 2 (INDICATOR)',
          'position 3 (FREQUENCY)',
        ]) {
          expect(notice).toContain(position);
        }
      });

      it.each([
        ['+.NGDP_RPCH.A', [1]],
        ['++.NGDP_RPCH.A', [1]],
        [' + .NGDP_RPCH.A', [1]],
        ['USA.NGDP_RPCH.+', [3]],
      ])(
        'fails %j as empty_key_segment at %j before any data request',
        async (key, emptyPositions) => {
          const response = await query(key);
          const error = contractError(response);

          expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
          expect(error.data).toMatchObject({ reason: 'empty_key_segment', emptyPositions });
          expect(error.message).toContain('*');
          expect(contentText(response)).toContain(
            'Put `*` at that position to match every code there, or a code from imf_get_database to pin it.',
          );
          expect(mockSvc.fetchData).not.toHaveBeenCalled();
          expect(mockSvc.fetchAvailabilityConstraint).not.toHaveBeenCalled();
        },
      );

      it('still rejects * in a + list and an unknown + member once empty members are dropped', async () => {
        expect(contractError(await query('USA+*.NGDP_RPCH.A')).data).toMatchObject({
          reason: 'wildcard_in_code_list',
          positions: [1],
        });
        expect(contractError(await query('USA++*.NGDP_RPCH.A')).data).toMatchObject({
          reason: 'wildcard_in_code_list',
          positions: [1],
        });
        expect(contractError(await query('USA+US.NGDP_RPCH.A')).data).toMatchObject({
          reason: 'invalid_key_code',
          invalidCodes: [expect.objectContaining({ position: 1, code: 'US' })],
        });
        expect(mockSvc.fetchData).not.toHaveBeenCalled();
      });

      it('advertises key in tools/list as a plain string with no pattern', () => {
        const key = z.toJSONSchema(imfQueryDataset.input).properties?.key as Record<
          string,
          unknown
        >;

        expect(key.type).toBe('string');
        expect(key).not.toHaveProperty('pattern');
      });

      it('#69 fails key_too_long naming the longest position when the portal refuses the URL length', async () => {
        mockSvc.fetchData.mockRejectedValue(
          new McpError(
            JsonRpcErrorCode.InvalidParams,
            'The IMF portal refused the data request because its URL is too long.',
            { reason: 'key_too_long', status: 400 },
          ),
        );

        const response = await query('USA+GBR+DEU+TUR.NGDP_RPCH+NGDPD.A');
        const error = contractError(response);
        const text = unescapeMarkdown(contentText(response));

        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data).toMatchObject({
          reason: 'key_too_long',
          position: 1,
          dimension: 'COUNTRY',
          memberCount: 4,
        });
        expect(error.message).toContain('position 1 (COUNTRY)');
        expect(error.message).toContain('4 codes');
        expect(error.data?.recovery).toEqual({ hint: contractRecovery('key_too_long') });
        expect(text).toContain(contractRecovery('key_too_long'));
        expect(mockSvc.fetchData).toHaveBeenCalledTimes(1);
      });

      it('#69 counts a single code at the longest position in the singular', async () => {
        mockSvc.fetchData.mockRejectedValue(
          new McpError(
            JsonRpcErrorCode.InvalidParams,
            'The IMF portal refused the data request because its URL is too long.',
            { reason: 'key_too_long', status: 414 },
          ),
        );

        const error = contractError(await query('GBR.NGDP_RPCH.A'));

        expect(error.data).toMatchObject({ reason: 'key_too_long', memberCount: 1 });
        expect(error.message).toMatch(/lists 1 code\./);
      });

      it('#69 declares key_too_long as an InvalidParams whose recovery names * and splitting the call', () => {
        const entry = imfQueryDataset.errors?.find((e) => e.reason === 'key_too_long');

        expect(entry).toMatchObject({ code: JsonRpcErrorCode.InvalidParams, severity: 'warning' });
        expect(entry?.recovery).toContain('*');
        expect(entry?.recovery).toMatch(/split/i);
      });
    });
  });

  describe('#56 staged tables declare their column types', () => {
    const STAGED_COLUMNS = {
      dataflow_id: 'VARCHAR',
      series_key: 'VARCHAR',
      time_period: 'VARCHAR',
      value: 'DOUBLE',
      status: 'VARCHAR',
      unit: 'VARCHAR',
      scale: 'VARCHAR',
      decimals: 'INTEGER',
      // Registered on every table, NULL when nothing is published (#64).
      series_reference_period: 'VARCHAR',
      reference_period: 'VARCHAR',
      publication_date: 'VARCHAR',
      update_date: 'VARCHAR',
    };
    const GTM = 'GTM.XDC_USD.PA_RT.M';

    /** Consecutive monthly labels from 1971-M01, so rows stage in time order. */
    const monthly = (values: Array<{ value: number | null; status: string | null }>) =>
      values.map(({ value, status }, index) => ({
        series_key: GTM,
        time_period: `${1971 + Math.floor(index / 12)}-M${String((index % 12) + 1).padStart(2, '0')}`,
        value,
        status,
      }));

    /** Fractional exchange rates, including the three the whole-number sniff truncated to 0, 3 and 7. */
    const FRACTIONAL = [
      0.999999999,
      3.3913,
      7.62418,
      ...Array.from({ length: 27 }, (_, i) => 7.5 + (i + 1) / 64),
    ].map((value) => ({ value, status: null }));

    let canvas: DataCanvas;
    let canvasId: string;

    beforeEach(async () => {
      const provider = new DuckdbProvider({
        defaultRowLimit: 10_000,
        exportRootPath: '.canvas-exports',
        memoryLimitMb: 128,
        schemaSniffRows: 100,
      });
      canvas = new DataCanvas(
        provider,
        new CanvasRegistry(provider, {
          absoluteCapMs: 60_000,
          maxCanvasesPerTenant: 10,
          sweeperIntervalMs: 0,
          ttlMs: 60_000,
        }),
      );
      // Load the native binding in fixture setup, outside the staged-value assertions.
      ({ canvasId } = await canvas.acquire(undefined, createMockContext({ tenantId: 'test' })));
      (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue(canvas);
    });

    afterEach(async () => {
      await canvas.shutdown(createMockContext({ tenantId: 'test' }));
    });

    /** Stage `rows` through the tool on a real DuckDB canvas, then read the table back. */
    const stageAndRead = async (rows: ReturnType<typeof monthly>) => {
      serveErRows(rows);
      const response = await runToolContract(
        imfQueryDataset,
        { dataflow_id: 'ER', key: GTM, output_mode: 'canvas', canvas_id: canvasId },
        { context: { tenantId: 'test' } },
      );
      const structured = response.structuredContent as {
        canvas_id: string;
        table_name: string;
        observation_count: number;
        observations: Array<{ time_period: string; value: number | null }>;
      };
      const instance = await canvas.acquire(
        structured.canvas_id,
        createMockContext({ tenantId: 'test' }),
      );
      const [table] = await instance.describe();
      const { rows: staged } = await instance.query(
        `SELECT time_period, value, status, decimals FROM ${structured.table_name} ORDER BY time_period`,
      );
      return {
        structured,
        columns: Object.fromEntries(table!.columns.map((column) => [column.name, column.type])),
        staged,
      };
    };

    it('passes registerTable an explicit schema naming every staged row field', async () => {
      const registerTable = vi.fn().mockResolvedValue({
        tableName: 'imf_schema',
        rowCount: MOCK_OBSERVATIONS.length,
        columns: [],
      });
      (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-schema', registerTable }),
      });

      await imfQueryDataset.handler(
        imfQueryDataset.input.parse({
          dataflow_id: 'FM',
          key: 'USA.NGDP_RPCH.A',
          output_mode: 'canvas',
        }),
        createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors }),
      );

      const [, rows, options] = registerTable.mock.calls[0] as [
        string,
        Array<Record<string, unknown>>,
        { schema?: Array<{ name: string; type: string }> },
      ];
      expect(options.schema).toEqual(
        Object.entries(STAGED_COLUMNS).map(([name, type]) => ({ name, type })),
      );
      expect(Object.keys(rows[0]!)).toEqual(Object.keys(STAGED_COLUMNS));
    });

    it('keeps fractional values exact after 100+ leading whole numbers', async () => {
      const rows = monthly([
        ...Array.from({ length: 120 }, () => ({ value: 1, status: null })),
        ...FRACTIONAL,
      ]);

      const { structured, columns, staged } = await stageAndRead(rows);

      expect(columns).toEqual(STAGED_COLUMNS);
      expect(structured.observation_count).toBe(rows.length);
      expect(staged.map((row) => row.value)).toEqual(rows.map((row) => row.value));
      // The inline preview is the staged table's first rows (#76).
      expect(staged.slice(0, structured.observations.length).map((row) => row.value)).toEqual(
        structured.observations.map((obs) => obs.value),
      );
      expect(staged.map((row) => row.decimals)).toEqual(Array(rows.length).fill(3));
    });

    it('reads numbers back as numbers after 100+ leading null values kept for their status', async () => {
      const rows = monthly([
        ...Array.from({ length: 110 }, () => ({ value: null, status: 'T' })),
        ...FRACTIONAL,
      ]);

      const { columns, staged } = await stageAndRead(rows);

      expect(columns.value).toBe('DOUBLE');
      expect(staged).toHaveLength(rows.length);
      expect(staged.slice(0, 110).every((row) => row.value === null && row.status === 'T')).toBe(
        true,
      );
      expect(staged.slice(110).map((row) => row.value)).toEqual(FRACTIONAL.map((row) => row.value));
      expect(staged.slice(110).every((row) => typeof row.value === 'number')).toBe(true);
    });
  });

  describe('#53 last_n_observations', () => {
    const USA = 'USA.CPI._T.IX.M';
    const JAM = 'JAM.CPI._T.IX.M';
    const SLB = 'SLB.CPI._T.IX.M';
    const row = (series_key: string, time_period: string, value: number | null) => ({
      series_key,
      time_period,
      value,
      status: null,
    });

    /**
     * The tail of `USA+JAM+SLB.CPI._T.IX.M` as the portal ships it, time-sorted
     * across series the way the service returns rows. JAM and SLB each end in a
     * null padding cell, and `lastNObservations` counts that cell toward N.
     */
    const CPI_TAIL = [
      row(SLB, '2026-M02', 135.2557),
      row(SLB, '2026-M03', 130.9734),
      row(SLB, '2026-M04', null),
      row(JAM, '2026-M06', 150.9),
      row(USA, '2026-M06', 153.150000802548),
      row(JAM, '2026-M07', 152.7),
      row(USA, '2026-M07', 153.1344084418875),
      row(JAM, '2026-M08', null),
      row(USA, '2026-M08', 153.6214404131058),
    ];
    /** What `?lastNObservations=1` returns for the same key: the padding cells are JAM's and SLB's last. */
    const CPI_FORWARDED_N1 = [
      row(SLB, '2026-M04', null),
      row(JAM, '2026-M08', null),
      row(USA, '2026-M08', 153.6214404131058),
    ];

    /** `WEO USA.NGDP_RPCH.A`'s tail: the latest period is a projection year. */
    const WEO_TAIL = ['2018', '2019', '2020', '2021', '2029', '2030', '2031'].map((year, i) =>
      row('USA.NGDP_RPCH.A', year, i + 0.5),
    );

    /** `CPI`'s five-position key shape, codelists empty so any code passes unchecked. */
    const CPI_STRUCTURE = {
      ...MOCK_STRUCTURE,
      dataflowId: 'CPI',
      keyFormat: 'COUNTRY.INDEX_TYPE.COICOP_1999.TYPE_OF_TRANSFORMATION.FREQUENCY',
      dimensions: [
        'COUNTRY',
        'INDEX_TYPE',
        'COICOP_1999',
        'TYPE_OF_TRANSFORMATION',
        'FREQUENCY',
      ].map((id, position) => ({ id, name: id, position, codelist: [] })),
    };

    beforeEach(() => {
      mockSvc.fetchDataflowStructure.mockImplementation((dataflowId: string) =>
        Promise.resolve(dataflowId === 'CPI' ? CPI_STRUCTURE : MOCK_STRUCTURE),
      );
    });

    const serveRows = (...responses: Array<ReturnType<typeof row>[]>) => {
      for (const observations of responses) {
        mockSvc.fetchData.mockResolvedValueOnce({ ...MOCK_QUERY_RESULT, observations });
      }
    };
    /** The `lastNObservations` argument of each data request, in call order. */
    const forwardedN = () => mockSvc.fetchData.mock.calls.map((call) => call[8]);
    const contentText = (response: Awaited<ReturnType<typeof runToolContract>>) =>
      (response.content as Array<{ text?: string }>).map((block) => block.text ?? '').join('\n');
    const periods = (response: Awaited<ReturnType<typeof runToolContract>>) =>
      (
        response.structuredContent as {
          observations: Array<{ series_key: string; time_period: string }>;
        }
      ).observations.map((obs) => `${obs.series_key.slice(0, 3)} ${obs.time_period}`);

    describe('input bounds', () => {
      it('#92 accepts any whole number from 1, and treats a blank as unset', () => {
        const base = { dataflow_id: 'CPI', key: USA };
        for (const n of [1, 10_000, 1_000_000, 1_000_001, 2_147_483_647, 2 ** 53, 1e21]) {
          expect(
            imfQueryDataset.input.parse({ ...base, last_n_observations: n }).last_n_observations,
          ).toBe(n);
        }
        expect(
          imfQueryDataset.input.parse({ ...base, last_n_observations: '' }).last_n_observations,
        ).toBeUndefined();
      });

      it('#92 advertises an integer from 1 with no last_n_observations maximum', () => {
        const lastN = z.toJSONSchema(imfQueryDataset.input).properties
          ?.last_n_observations as z.core.JSONSchema.Schema;

        expect(lastN).toMatchObject({ type: 'integer', minimum: 1 });
        expect(lastN).not.toHaveProperty('maximum');
        expect(lastN.description).not.toContain('1,000,000');
      });

      it('#92 with IMF_CLAMP_LIMITS=false advertises and enforces 1,000,000', async () => {
        vi.resetModules();
        vi.stubEnv('IMF_CLAMP_LIMITS', 'false');
        try {
          const { imfQueryDataset: strict } = await import(
            '@/mcp-server/tools/definitions/imf-query-dataset.tool.js'
          );
          const lastN = z.toJSONSchema(strict.input).properties
            ?.last_n_observations as z.core.JSONSchema.Schema;
          const base = { dataflow_id: 'CPI', key: USA };

          expect(lastN).toMatchObject({ type: 'integer', minimum: 1, maximum: 1_000_000 });
          expect(lastN.description).toContain('from 1 to 1,000,000');
          expect(
            strict.input.parse({ ...base, last_n_observations: 1_000_000 }).last_n_observations,
          ).toBe(1_000_000);
          const response = await runToolContract(strict, {
            ...base,
            last_n_observations: 1_000_001,
          });
          expect(contractError(response).data?.issues).toEqual([
            expect.objectContaining({ code: 'too_big', path: ['last_n_observations'] }),
          ]);
        } finally {
          vi.unstubAllEnvs();
          vi.resetModules();
        }
      });

      it.each([
        [0, 'too_small'],
        [-1, 'too_small'],
        [1.5, 'invalid_type'],
        [true, 'invalid_type'],
      ])('rejects %s as %s before any upstream call', async (value, issueCode) => {
        const error = contractError(
          await runToolContract(imfQueryDataset, {
            dataflow_id: 'CPI',
            key: USA,
            last_n_observations: value as number,
          }),
        );

        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data?.issues).toEqual([
          expect.objectContaining({ code: issueCode, path: ['last_n_observations'] }),
        ]);
        expect(mockSvc.findDataflow).not.toHaveBeenCalled();
        expect(mockSvc.fetchData).not.toHaveBeenCalled();
      });
    });

    it('leaves the request and the result unchanged when absent', async () => {
      serveRows(CPI_TAIL);

      const response = await runToolContract(imfQueryDataset, { dataflow_id: 'CPI', key: USA });

      expect(forwardedN()).toEqual([undefined]);
      expect(response.structuredContent).not.toHaveProperty('last_n_observations');
      expect(contentText(response)).not.toContain('Last observations');
      expect((response.structuredContent as { observation_count: number }).observation_count).toBe(
        7,
      );
    });

    it('forwards N with no period bound and returns each series’ last N on both channels', async () => {
      serveRows([row(JAM, '2026-M07', 152.7), row(USA, '2026-M08', 153.6214404131058)]);

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'CPI',
        key: 'USA+JAM.CPI._T.IX.M',
        last_n_observations: 1,
      });
      const structured = response.structuredContent as {
        last_n_observations?: number;
        observation_count: number;
      };

      expect(forwardedN()).toEqual([1]);
      expect(periods(response)).toEqual(['JAM 2026-M07', 'USA 2026-M08']);
      expect(structured.last_n_observations).toBe(1);
      expect(structured.observation_count).toBe(2);
      expect(contentText(response)).toContain('**Last observations:** 1 per series');
      expect(contentText(response)).toContain(
        '| USA.CPI._T.IX.M | 2026-M08 | 153.6214404131058 | — |',
      );
    });

    it('re-fetches without N when padding fills a series’ last N, so JAM and SLB are not lost', async () => {
      serveRows(CPI_FORWARDED_N1, CPI_TAIL);

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'CPI',
        key: 'USA+JAM+SLB.CPI._T.IX.M',
        last_n_observations: 1,
      });

      expect(forwardedN()).toEqual([1, undefined]);
      expect(periods(response)).toEqual(['SLB 2026-M03', 'JAM 2026-M07', 'USA 2026-M08']);
      expect((response.structuredContent as { observation_count: number }).observation_count).toBe(
        3,
      );
      expect(contentText(response)).toContain('| JAM.CPI._T.IX.M | 2026-M07 | 152.7 | — |');
      expect(contentText(response)).toContain('| SLB.CPI._T.IX.M | 2026-M03 | 130.9734 | — |');
    });

    it('selects past the padding at N=2, and returns a short series whole', async () => {
      const forwarded = [
        row(SLB, '2026-M03', 130.9734),
        row(SLB, '2026-M04', null),
        row(JAM, '2026-M07', 152.7),
        row(USA, '2026-M07', 153.1344084418875),
        row(JAM, '2026-M08', null),
        row(USA, '2026-M08', 153.6214404131058),
      ];
      // LCA publishes one real observation after its padding.
      const LCA = 'LCA.CPI._T.IX.M';
      const full = [row(LCA, '2026-M01', null), row(LCA, '2026-M02', 99.1), ...CPI_TAIL];
      serveRows([row(LCA, '2026-M01', null), row(LCA, '2026-M02', 99.1), ...forwarded], full);

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'CPI',
        key: 'USA+JAM+SLB+LCA.CPI._T.IX.M',
        last_n_observations: 2,
      });

      expect(forwardedN()).toEqual([2, undefined]);
      expect(periods(response)).toEqual([
        'LCA 2026-M02',
        'SLB 2026-M02',
        'SLB 2026-M03',
        'JAM 2026-M06',
        'JAM 2026-M07',
        'USA 2026-M07',
        'USA 2026-M08',
      ]);
    });

    it('keeps the forwarded rows when the padding drop removes nothing', async () => {
      serveRows(CPI_TAIL.filter((obs) => obs.value !== null && obs.time_period >= '2026-M03'));

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'CPI',
        key: 'USA+JAM+SLB.CPI._T.IX.M',
        last_n_observations: 10_000,
      });

      expect(forwardedN()).toEqual([10_000]);
      expect(periods(response)).toEqual([
        'SLB 2026-M03',
        'JAM 2026-M06',
        'USA 2026-M06',
        'JAM 2026-M07',
        'USA 2026-M07',
        'USA 2026-M08',
      ]);
    });

    it('#65 does not re-fetch when every padded series came back shorter than N', async () => {
      // N exceeds every series, so the forwarded response is the whole key,
      // padding included: dropping it loses nothing, and one request suffices.
      serveRows(CPI_TAIL);

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'CPI',
        key: 'USA+JAM+SLB.CPI._T.IX.M',
        last_n_observations: 10_000,
      });

      expect(forwardedN()).toEqual([10_000]);
      expect(periods(response)).toEqual([
        'SLB 2026-M02',
        'SLB 2026-M03',
        'JAM 2026-M06',
        'USA 2026-M06',
        'JAM 2026-M07',
        'USA 2026-M07',
        'USA 2026-M08',
      ]);
    });

    it.each([10_001, 1_000_000])(
      '#65 forwards N=%s upstream and returns the whole series',
      async (n) => {
        serveRows(WEO_TAIL);

        const response = await runToolContract(imfQueryDataset, {
          dataflow_id: 'WEO',
          key: 'USA.NGDP_RPCH.A',
          last_n_observations: n,
        });

        expect(forwardedN()).toEqual([n]);
        expect(periods(response)).toEqual(WEO_TAIL.map((obs) => `USA ${obs.time_period}`));
        expect(response.structuredContent).toMatchObject({
          last_n_observations: n,
          observation_count: 7,
          truncated: false,
        });
        expect(contentText(response)).toContain(`**Last observations:** ${n} per series`);
      },
    );

    it('#92 returns the same padded series at N=2147483647 as at 1000000, in one request and with no notice', async () => {
      const key = 'USA+JAM+SLB.CPI._T.IX.M';
      const call = async (n: number) => {
        mockSvc.fetchData.mockClear();
        serveRows(CPI_TAIL);
        const response = await runToolContract(imfQueryDataset, {
          dataflow_id: 'CPI',
          key,
          last_n_observations: n,
        });
        expect(mockSvc.fetchData).toHaveBeenCalledTimes(1);
        return response;
      };
      const within = await call(1_000_000);
      const past = await call(2_147_483_647);

      expect(periods(past)).toEqual([
        'SLB 2026-M02',
        'SLB 2026-M03',
        'JAM 2026-M06',
        'USA 2026-M06',
        'JAM 2026-M07',
        'USA 2026-M07',
        'USA 2026-M08',
      ]);
      expect(past.structuredContent).toEqual({
        ...(within.structuredContent as object),
        last_n_observations: 2_147_483_647,
      });
      expect(past.structuredContent).not.toHaveProperty('notice');
      expect(contentText(past)).toContain('**Last observations:** 2147483647 per series');
    });

    it('#65 still selects each series’ last N locally above 10,000', async () => {
      /** Two daily series of 10,005 days each, time-sorted across series. */
      const daily = (seriesKey: string) =>
        Array.from({ length: 10_005 }, (_, i) =>
          row(seriesKey, new Date(Date.UTC(1990, 0, 1 + i)).toISOString().slice(0, 10), i),
        );
      serveRows(
        [...daily('USA.X.D'), ...daily('GBR.X.D')].sort((a, b) =>
          a.time_period.localeCompare(b.time_period),
        ),
      );
      let staged: Array<Record<string, unknown>> = [];
      (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
        acquire: vi.fn().mockResolvedValue({
          canvasId: 'canvas-last-n',
          registerTable: vi.fn(async (_name: string, rows: Array<Record<string, unknown>>) => {
            if (!_name.endsWith('_codes')) staged = rows;
            return { tableName: 'imf_last_n', rowCount: rows.length, columns: [] };
          }),
        }),
      });

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'WEO',
        key: 'USA+GBR.X.D',
        last_n_observations: 10_001,
      });

      expect(forwardedN()).toEqual([10_001]);
      expect(response.structuredContent).toMatchObject({ observation_count: 20_002 });
      for (const seriesKey of ['USA.X.D', 'GBR.X.D']) {
        const values = staged.filter((r) => r.series_key === seriesKey).map((r) => r.value);
        expect(values).toHaveLength(10_001);
        expect(values[0]).toBe(4);
        expect(values.at(-1)).toBe(10_004);
      }
    });

    it('#102 forwards N with just a start and preserves it on padding recovery', async () => {
      serveRows(CPI_FORWARDED_N1, CPI_TAIL);
      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'CPI',
        key: 'USA+JAM+SLB.CPI._T.IX.M',
        start_period: '2026-M03',
        last_n_observations: 1,
      });
      expect(forwardedN()).toEqual([1, undefined]);
      expect(mockSvc.fetchData.mock.calls.map((args) => args[4])).toEqual(['2026-M03', '2026-M03']);
      expect(periods(response)).toEqual(['SLB 2026-M03', 'JAM 2026-M07', 'USA 2026-M08']);
    });

    it('never forwards N with end_period, and selects the last N inside the window', async () => {
      serveRows(WEO_TAIL);

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'WEO',
        key: 'USA.NGDP_RPCH.A',
        end_period: '2020',
        last_n_observations: 1,
      });

      expect(forwardedN()).toEqual([undefined]);
      expect(periods(response)).toEqual(['USA 2020']);
      expect(response.structuredContent).toMatchObject({
        end_period: '2020',
        last_n_observations: 1,
      });
    });

    it('selects each series’ last N inside a start_period/end_period window', async () => {
      serveRows(CPI_TAIL);

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'CPI',
        key: 'USA+JAM+SLB.CPI._T.IX.M',
        start_period: '2026-03',
        end_period: '2026-07',
        last_n_observations: 2,
      });

      expect(forwardedN()).toEqual([undefined]);
      expect(periods(response)).toEqual([
        'SLB 2026-M03',
        'JAM 2026-M06',
        'USA 2026-M06',
        'JAM 2026-M07',
        'USA 2026-M07',
      ]);
    });

    it('reports no_data exactly as without N, including a response that is all padding', async () => {
      const allPadding = [row(JAM, '2026-M08', null)];
      serveRows(allPadding, allPadding, allPadding);

      const withN = contractError(
        await runToolContract(imfQueryDataset, {
          dataflow_id: 'CPI',
          key: JAM,
          last_n_observations: 1,
        }),
      );
      const without = contractError(
        await runToolContract(imfQueryDataset, { dataflow_id: 'CPI', key: JAM }),
      );

      expect(forwardedN()).toEqual([1, undefined, undefined]);
      expect(withN.data).toMatchObject({ reason: 'no_data' });
      expect(withN.message).toBe(without.message);
    });

    it('reports no_data_in_range with the same range as without N', async () => {
      serveRows([], WEO_TAIL, [], WEO_TAIL);
      const input = { dataflow_id: 'WEO', key: 'USA.NGDP_RPCH.A', end_period: '2010' };

      const withN = contractError(
        await runToolContract(imfQueryDataset, { ...input, last_n_observations: 1 }),
      );
      const without = contractError(await runToolContract(imfQueryDataset, input));

      expect(forwardedN()).toEqual([undefined, undefined, undefined, undefined]);
      expect(mockSvc.fetchData.mock.calls.map((args) => args[5])).toEqual([
        '2010',
        undefined,
        '2010',
        undefined,
      ]);
      expect(withN.data).toMatchObject({
        reason: 'no_data_in_range',
        available_range: { first: '2018', last: '2031' },
        excluded_observation_count: 7,
      });
      expect(withN.message).toBe(without.message);
    });

    it('stages only the selected observations with output_mode canvas', async () => {
      let staged: Array<Record<string, unknown>> = [];
      const registerTable = vi.fn(
        async (_tableName: string, rows: Array<Record<string, unknown>>) => {
          if (!_tableName.endsWith('_codes')) staged = rows;
          return { tableName: 'imf_last_n', rowCount: rows.length, columns: [] };
        },
      );
      (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-last-n', registerTable }),
      });
      serveRows(CPI_FORWARDED_N1, CPI_TAIL);

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'CPI',
        key: 'USA+JAM+SLB.CPI._T.IX.M',
        last_n_observations: 1,
        output_mode: 'canvas',
      });

      expect(response.structuredContent).toMatchObject({
        staged: true,
        truncated: false,
        observation_count: 3,
        last_n_observations: 1,
      });
      expect(staged.map((stagedRow) => [stagedRow.series_key, stagedRow.time_period])).toEqual([
        [SLB, '2026-M03'],
        [JAM, '2026-M07'],
        [USA, '2026-M08'],
      ]);
      // The inline preview is drawn from the selected rows too, not the fetched ones.
      const { observations } = response.structuredContent as {
        observations: Array<{ series_key: string; time_period: string }>;
      };
      expect(observations.map((obs) => [obs.series_key, obs.time_period])).toEqual([
        [SLB, '2026-M03'],
        [JAM, '2026-M07'],
        [USA, '2026-M08'],
      ]);
      expect(contentText(response)).toContain('**Last observations:** 1 per series');
    });

    it('stages only the selected observations when an over-budget result spills', async () => {
      let staged: Array<Record<string, unknown>> = [];
      const registerTable = vi.fn(
        async (_tableName: string, rows: Array<Record<string, unknown>>) => {
          if (!_tableName.endsWith('_codes')) staged = rows;
          return { tableName: 'imf_last_n', rowCount: rows.length, columns: [] };
        },
      );
      (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-last-n', registerTable }),
      });
      /** Two daily series of 2,000 days each; N=1,500 keeps 3,000 rows, well over the inline budget. */
      const daily = (seriesKey: string) =>
        Array.from({ length: 2000 }, (_, i) =>
          row(seriesKey, new Date(Date.UTC(2000, 0, 1 + i)).toISOString().slice(0, 10), i),
        );
      serveRows(
        [...daily('USA.X.D'), ...daily('GBR.X.D')].sort((a, b) =>
          a.time_period.localeCompare(b.time_period),
        ),
      );

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'WEO',
        key: 'USA+GBR.X.D',
        start_period: '2000-01-01',
        last_n_observations: 1500,
      });

      expect(response.structuredContent).toMatchObject({
        staged: true,
        truncated: true,
        observation_count: 3000,
      });
      expect(staged).toHaveLength(3000);
      for (const seriesKey of ['USA.X.D', 'GBR.X.D']) {
        const values = staged.filter((r) => r.series_key === seriesKey).map((r) => r.value);
        expect(values).toHaveLength(1500);
        expect(values[0]).toBe(500);
        expect(values.at(-1)).toBe(1999);
      }
      // The preview is the staged table's first rows, never a row N left out.
      const { observations } = response.structuredContent as {
        observations: Array<{ series_key: string; time_period: string }>;
      };
      const identity = (r: Record<string, unknown>) => [r.series_key, r.time_period];
      expect(observations).toHaveLength(100);
      expect(observations.map(identity)).toEqual(staged.slice(0, 100).map(identity));
    });
  });

  // -------------------------------------------------------------------------
  // #67: a blank optional input is unset
  // -------------------------------------------------------------------------

  describe('#67 blank optional inputs', () => {
    const base = { dataflow_id: 'WEO', key: 'USA.NGDP_RPCH.A' };
    const contractRecoveryFor = (reason: string) =>
      imfQueryDataset.errors?.find((entry) => entry.reason === reason)?.recovery ?? '';
    /** Everything the call sent upstream: the dataflow lookup, the DSD lookup, the data request. */
    const upstreamCalls = () => ({
      find: mockSvc.findDataflow.mock.calls.map((call) => call.slice(0, 3)),
      structure: mockSvc.fetchDataflowStructure.mock.calls.map((call) => call.slice(0, 3)),
      data: mockSvc.fetchData.mock.calls.map((call) => [...call.slice(0, 6), call[9], call[8]]),
    });
    const callAndCapture = async (args: typeof base & Record<string, unknown>) => {
      mockSvc.findDataflow.mockClear();
      mockSvc.fetchDataflowStructure.mockClear();
      mockSvc.fetchData.mockClear();
      const response = await runToolContract(imfQueryDataset, args);
      return { response, calls: upstreamCalls() };
    };

    it.each(
      [
        'agency_id',
        'version',
        'start_period',
        'end_period',
        'include_methodology_notes',
        'last_n_observations',
        'missing_series_limit',
        'missing_series_offset',
        'canvas_id',
        'output_mode',
      ].flatMap((field) => ['', '   '].map((blank) => [field, blank])),
    )('reads %s: %j exactly as if it were omitted', async (field, blank) => {
      const omitted = await callAndCapture(base);
      const sent = await callAndCapture({ ...base, [field]: blank });

      expect(sent.response.isError).toBeFalsy();
      expect(sent.response.structuredContent).toEqual(omitted.response.structuredContent);
      expect(sent.response.content).toEqual(omitted.response.content);
      expect(sent.calls).toEqual(omitted.calls);
      expect(sent.calls.find).toEqual([['WEO', undefined, undefined]]);
    });

    it('#88 reads include_methodology_notes "true" and "false" as booleans and rejects other strings', async () => {
      for (const [sent, forwarded] of [
        ['true', true],
        [' false ', false],
      ] as const) {
        const { response, calls } = await callAndCapture({
          ...base,
          include_methodology_notes: sent,
        });
        expect(response.isError).toBeFalsy();
        expect(calls.data.map((call) => call.at(-2))).toEqual([forwarded]);
      }

      const { response, calls } = await callAndCapture({
        ...base,
        include_methodology_notes: 'yes',
      });
      expect(contractError(response).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(calls.find).toEqual([]);
    });

    it('reads last_n_observations "1" as 1, forwarded and echoed', async () => {
      const { response, calls } = await callAndCapture({ ...base, last_n_observations: '1' });

      expect(response.isError).toBeFalsy();
      expect(calls.data.map((call) => call.at(-1))).toEqual([1]);
      expect(response.structuredContent).toMatchObject({ last_n_observations: 1 });
    });

    it.each(['01', '1e3', '1.0'])(
      'still rejects last_n_observations %j before any upstream call',
      async (sent) => {
        const { response, calls } = await callAndCapture({ ...base, last_n_observations: sent });

        expect(contractError(response).code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(calls.find).toEqual([]);
        expect(calls.data).toEqual([]);
      },
    );

    it('validates a non-blank value as before', async () => {
      const period = contractError(
        (await callAndCapture({ ...base, start_period: '2023-13' })).response,
      );
      const mode = contractError(
        (await callAndCapture({ ...base, output_mode: 'inline' })).response,
      );
      const canvas = contractError(
        (await callAndCapture({ ...base, canvas_id: 'not a canvas id' })).response,
      );

      expect(period.data).toMatchObject({ reason: 'invalid_period_format' });
      expect(mode.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(canvas.code).toBe(JsonRpcErrorCode.InvalidParams);
    });

    it('resolves the DSD and data under the catalog agency and version, not the input spelling', async () => {
      const { response, calls } = await callAndCapture({
        ...base,
        agency_id: ' imf.res ',
        version: ' 9.0.0 ',
      });

      expect(response.isError).toBeFalsy();
      expect(calls.find).toEqual([['WEO', ' imf.res ', ' 9.0.0 ']]);
      expect(calls.structure).toEqual([['WEO', 'IMF.RES', '9.0.0']]);
      expect(calls.data[0]?.slice(0, 3)).toEqual(['IMF.RES', 'WEO', '9.0.0']);
    });

    it('fails dataflow_not_found with the message naming where the id exists', async () => {
      mockSvc.findDataflow.mockResolvedValue(undefined);
      const miss =
        "Dataflow 'WEO' not found under version '9.0.1'. It exists under IMF.RES 9.0.0 — omit agency_id and version to use it.";
      const hint = 'Keep dataflow_id as it is; only agency_id and version missed.';
      mockSvc.describeDataflowMiss.mockResolvedValue({ message: miss, hint });

      const response = await runToolContract(imfQueryDataset, { ...base, version: '9.0.1' });
      const error = contractError(response);
      const text = (response.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('');

      expect(error.data).toMatchObject({ reason: 'dataflow_not_found' });
      expect(error.message).toBe(miss);
      // The message already carries the fix, so the static recovery is not appended to it.
      expect(error.data?.recovery).toEqual({ hint });
      expect(text).toContain(miss);
      expect(text).not.toContain(contractRecoveryFor('dataflow_not_found'));
      expect(text.split('omit agency_id and version')).toHaveLength(2);
      expect(mockSvc.describeDataflowMiss).toHaveBeenCalledWith(
        'WEO',
        undefined,
        '9.0.1',
        expect.anything(),
      );
      expect(mockSvc.fetchData).not.toHaveBeenCalled();
    });

    it('keeps the declared dataflow_not_found recovery when the id exists nowhere', async () => {
      mockSvc.findDataflow.mockResolvedValue(undefined);

      const response = await runToolContract(imfQueryDataset, { ...base, dataflow_id: 'NOPE' });
      const error = contractError(response);
      const text = (response.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('');

      expect(error.message).toBe("Dataflow 'NOPE' not found");
      expect(error.data?.recovery).toEqual({ hint: contractRecoveryFor('dataflow_not_found') });
      expect(text).toContain(contractRecoveryFor('dataflow_not_found'));
    });

    it('trims a padded start_period and end_period before the format check, as the key is trimmed', async () => {
      const padded = await callAndCapture({
        ...base,
        start_period: ' 2021 ',
        end_period: '\t2022\n',
      });
      const plain = await callAndCapture({ ...base, start_period: '2021', end_period: '2022' });

      expect(padded.response.isError).toBeFalsy();
      expect(padded.response.structuredContent).toEqual(plain.response.structuredContent);
      expect(padded.response.content).toEqual(plain.response.content);
      expect(padded.calls).toEqual(plain.calls);
      expect(padded.response.structuredContent).toMatchObject({
        start_period: '2021',
        end_period: '2022',
      });
    });

    it('offers no blank as an input in any field description', () => {
      for (const [field, schema] of Object.entries(imfQueryDataset.input.shape)) {
        expect(schema.description ?? '', field).not.toMatch(/blank|empty string|''|""/i);
      }
    });
  });

  // -------------------------------------------------------------------------
  // #60: a requested series that returned nothing is named, not dropped
  // -------------------------------------------------------------------------

  describe('#60 missing_series', () => {
    interface MissingShape {
      key: string;
      missing_series?: Array<{
        series_key: string;
        reason: string;
        available_range?: { first: string; last: string };
      }>;
      missing_series_count?: number;
      observations: Array<{ series_key: string; time_period: string }>;
      staged: boolean;
      truncated: boolean;
    }

    const obs = (series_key: string, time_period: string, value: number | null = 1.5) => ({
      series_key,
      time_period,
      value,
      status: null,
    });

    const serveRows = (observations: ReturnType<typeof obs>[]) =>
      mockSvc.fetchData.mockResolvedValue({
        ...MOCK_QUERY_RESULT,
        observations,
        seriesAttributesByKey: Object.fromEntries(
          observations.map((row) => [row.series_key, NGDP_RPCH_ATTRS]),
        ),
      });

    const call = async (input: { key: string } & Record<string, unknown>) => {
      const response = await runToolContract(imfQueryDataset, { dataflow_id: 'WEO', ...input });
      return {
        response,
        structured: response.structuredContent as MissingShape,
        text: (response.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n'),
      };
    };

    it('names a + member the portal omitted as no_data, keeping every returned observation', async () => {
      // Live: WEO answers USA+ASM.NGDP_RPCH.A with USA's series alone, HTTP 200.
      serveRows([
        obs('USA.NGDP_RPCH.A', '2023', 2.9),
        obs('USA.NGDP_RPCH.A', '2024', 2.951816),
        obs('USA.NGDP_RPCH.A', '2031', 2.1),
      ]);

      const { structured, text } = await call({
        key: 'USA+ASM.NGDP_RPCH.A',
        end_period: '2024',
        last_n_observations: 1,
      });

      expect(structured.observations).toEqual([obs('USA.NGDP_RPCH.A', '2024', 2.951816)]);
      expect(structured.truncated).toBe(false);
      expect(structured.missing_series).toEqual([
        { series_key: 'ASM.NGDP_RPCH.A', reason: 'no_data' },
      ]);
      expect(structured.missing_series_count).toBe(1);
      expect(text.split('\n')).toContain('| ASM.NGDP_RPCH.A | no_data | — |');
    });

    it('#102 restricts history to the missing page with no period or latest-N selection', async () => {
      const key = 'USA+VEN+CAN+JPN.PCPI.M';
      mockSvc.fetchData
        .mockResolvedValueOnce({
          ...MOCK_QUERY_RESULT,
          observations: [obs('USA.PCPI.M', '2025-M01')],
        })
        .mockResolvedValueOnce({
          ...MOCK_QUERY_RESULT,
          observations: [obs('CAN.PCPI.M', '2002-M03')],
        });
      const { structured } = await call({
        key,
        start_period: '2025',
        last_n_observations: 1,
        missing_series_limit: 1,
        missing_series_offset: 1,
      });
      expect(
        mockSvc.fetchData.mock.calls.map((args) => [args[3], args[4], args[5], args[8]]),
      ).toEqual([
        [key, '2025', undefined, 1],
        ['CAN.PCPI.M', undefined, undefined, undefined],
      ]);
      expect(structured.missing_series).toEqual([
        {
          series_key: 'CAN.PCPI.M',
          reason: 'no_data_in_range',
          available_range: { first: '2002-M03', last: '2002-M03' },
        },
      ]);
    });

    it('#102 discloses failed history without losing selected rows or guessing a reason', async () => {
      mockSvc.fetchData
        .mockResolvedValueOnce({
          ...MOCK_QUERY_RESULT,
          observations: [obs('USA.PCPI.M', '2025-M01')],
        })
        .mockRejectedValueOnce(
          new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Unavailable', {
            reason: 'data_unavailable',
          }),
        );
      const { structured, text } = await call({ key: 'USA+CAN.PCPI.M', start_period: '2025' });
      expect(structured).toMatchObject({
        observations: [obs('USA.PCPI.M', '2025-M01')],
        notice: expect.stringContaining('not_checked'),
        missing_series_count: 1,
      });
      expect(structured.missing_series).toEqual([
        { series_key: 'CAN.PCPI.M', reason: 'not_checked' },
      ]);
      expect(text).toContain('| CAN.PCPI.M | not_checked | — |');
      expect(text).toContain('Retry the page');
    });

    it('#102 propagates cancellation and failures that leave the whole result unknown', async () => {
      for (const first of [
        [],
        [obs('USA.PCPI.M', '2024-M12')],
        [obs('USA.PCPI.M', '2025-M01', null)],
      ]) {
        mockSvc.fetchData
          .mockResolvedValueOnce({ ...MOCK_QUERY_RESULT, observations: first })
          .mockRejectedValueOnce(
            new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Unavailable', {
              reason: 'data_unavailable',
            }),
          );
        const { response } = await call({ key: 'USA.PCPI.M', start_period: '2025' });
        expect(contractError(response).data?.reason).toBe('data_unavailable');
      }
      mockSvc.fetchData
        .mockResolvedValueOnce({
          ...MOCK_QUERY_RESULT,
          observations: [obs('USA.PCPI.M', '2025-M01')],
        })
        .mockRejectedValueOnce(new McpError(JsonRpcErrorCode.RequestCancelled, 'Cancelled'));
      const { response } = await call({ key: 'USA+CAN.PCPI.M', start_period: '2025' });
      expect(contractError(response).code).toBe(JsonRpcErrorCode.RequestCancelled);
    });

    it('names a series whose data lies outside the window as no_data_in_range, with its span', async () => {
      serveRows([
        obs('VEN.PCPI.M', '2011-M01'),
        obs('VEN.PCPI.M', '2014-M06'),
        obs('VEN.PCPI.M', '2016-M12'),
        obs('USA.PCPI.M', '2020-M01'),
        obs('USA.PCPI.M', '2020-M02'),
        obs('USA.PCPI.M', '2020-M03'),
      ]);

      const { structured, text } = await call({
        key: 'USA+VEN.PCPI.M',
        start_period: '2020',
        end_period: '2020-03',
      });

      expect(structured.observations.map((row) => row.series_key)).toEqual([
        'USA.PCPI.M',
        'USA.PCPI.M',
        'USA.PCPI.M',
      ]);
      expect(structured.missing_series).toEqual([
        {
          series_key: 'VEN.PCPI.M',
          reason: 'no_data_in_range',
          available_range: { first: '2011-M01', last: '2016-M12' },
        },
      ]);
      expect(structured.missing_series_count).toBe(1);
      expect(text.split('\n')).toContain('| VEN.PCPI.M | no_data_in_range | 2011-M01 – 2016-M12 |');
    });

    it('reads a series whose only in-range cell is padding as no_data_in_range, and one of padding alone as no_data', async () => {
      serveRows([
        obs('VEN.PCPI.M', '2015-M01'),
        obs('VEN.PCPI.M', '2020-M02', null),
        obs('GBR.PCPI.M', '2020-M02', null),
        obs('USA.PCPI.M', '2020-M02'),
      ]);

      const { structured } = await call({
        key: 'USA+VEN+GBR.PCPI.M',
        start_period: '2020',
        end_period: '2020-03',
      });

      expect(structured.missing_series).toEqual([
        {
          series_key: 'VEN.PCPI.M',
          reason: 'no_data_in_range',
          available_range: { first: '2015-M01', last: '2015-M01' },
        },
        { series_key: 'GBR.PCPI.M', reason: 'no_data' },
      ]);
      expect(structured.missing_series_count).toBe(2);
    });

    it('keeps a * position as * in the requested series it names', async () => {
      serveRows([obs('USA.NGDP_RPCH.A', '2024'), obs('USA.NGDP_RPCH.Q', '2024-Q1')]);

      const { structured } = await call({ key: 'USA+ASM.NGDP_RPCH.*' });

      expect(structured.missing_series).toEqual([
        { series_key: 'ASM.NGDP_RPCH.*', reason: 'no_data' },
      ]);
      expect(structured.missing_series_count).toBe(1);
    });

    it('lists the cells in key order, every position combined', async () => {
      serveRows([obs('GBR.NGDPD.A', '2024')]);

      const { structured } = await call({ key: 'USA+GBR.NGDP_RPCH+NGDPD.A' });

      expect(structured.missing_series?.map((entry) => entry.series_key)).toEqual([
        'USA.NGDP_RPCH.A',
        'USA.NGDPD.A',
        'GBR.NGDP_RPCH.A',
      ]);
      expect(structured.missing_series_count).toBe(3);
    });

    it('names a lowercase member by its canonical spelling', async () => {
      mockSvc.fetchDataflowStructure.mockResolvedValue({
        ...MOCK_STRUCTURE,
        dimensions: [
          {
            ...MOCK_STRUCTURE.dimensions[0]!,
            codelist: [
              { id: 'USA', name: 'United States' },
              { id: 'ASM', name: 'American Samoa' },
            ],
          },
          MOCK_STRUCTURE.dimensions[1]!,
          MOCK_STRUCTURE.dimensions[2]!,
        ],
      });
      serveRows([obs('USA.NGDP_RPCH.A', '2024')]);

      const { structured } = await call({ key: 'usa+asm.NGDP_RPCH.A' });

      expect(structured.key).toBe('USA+ASM.NGDP_RPCH.A');
      expect(structured.missing_series).toEqual([
        { series_key: 'ASM.NGDP_RPCH.A', reason: 'no_data' },
      ]);
    });

    it('adds no requested series for a dropped empty or repeated + member', async () => {
      serveRows([obs('USA.NGDP_RPCH.A', '2024'), obs('GBR.NGDP_RPCH.A', '2024')]);

      const { structured } = await call({ key: 'USA++GBR+USA+.NGDP_RPCH.A' });

      expect(structured.key).toBe('USA+GBR.NGDP_RPCH.A');
      expect(structured).not.toHaveProperty('missing_series');
      expect(structured).not.toHaveProperty('missing_series_count');
    });

    /** `count` country codes `C00`…, all at the COUNTRY position of one key. */
    const countries = (count: number) =>
      Array.from({ length: count }, (_, index) => `C${String(index).padStart(2, '0')}`);

    it('lists every missing series up to the cap of 20, with no "of" count', async () => {
      const codes = countries(21);
      serveRows([obs(`${codes[0]}.NGDPD.A`, '2024')]);

      const { structured, text } = await call({ key: `${codes.join('+')}.NGDPD.A` });

      expect(structured.missing_series).toHaveLength(20);
      expect(structured.missing_series_count).toBe(20);
      expect(structured.missing_series?.at(-1)?.series_key).toBe('C20.NGDPD.A');
      expect(text).not.toMatch(/\d+ of \d+ listed/);
    });

    it('lists the first 20 in key order past the cap, and states both numbers', async () => {
      const codes = countries(31);
      serveRows([obs('C05.NGDPD.A', '2024')]);

      const { structured, text } = await call({ key: `${codes.join('+')}.NGDPD.A` });

      expect(structured.missing_series).toHaveLength(20);
      expect(structured.missing_series_count).toBe(30);
      expect(structured.missing_series?.map((entry) => entry.series_key)).toEqual(
        codes
          .filter((code) => code !== 'C05')
          .slice(0, 20)
          .map((code) => `${code}.NGDPD.A`),
      );
      expect(text).toContain('20 of 30');
      expect(text).toContain('C20.NGDPD.A');
      expect(text).not.toContain('C21.NGDPD.A');
    });

    it('counts a wide key without expanding its cells', async () => {
      // 300 × 300 × 300 = 27,000,000 requested series: expanding them would not
      // finish, and walking stops at the cap once the returned cells are passed.
      const members = (prefix: string) =>
        Array.from({ length: 300 }, (_, index) => `${prefix}${index}`).join('+');
      serveRows([obs('A0.B0.C0', '2024'), obs('A0.B0.C1', '2024')]);

      const { structured } = await call({ key: `${members('A')}.${members('B')}.${members('C')}` });

      expect(structured.missing_series_count).toBe(27_000_000 - 2);
      expect(structured.missing_series?.map((entry) => entry.series_key).slice(0, 3)).toEqual([
        'A0.B0.C2',
        'A0.B0.C3',
        'A0.B0.C4',
      ]);
      expect(structured.missing_series).toHaveLength(20);
    });

    it('returns output identical to the pre-#60 shape when every requested series returned', async () => {
      serveRows([obs('USA.NGDPD.A', '2024'), obs('USA.NGDP_RPCH.A', '2024')]);

      const { structured, text } = await call({ key: 'USA.NGDPD+NGDP_RPCH.A' });

      expect(structured).not.toHaveProperty('missing_series');
      expect(structured).not.toHaveProperty('missing_series_count');
      expect(text).not.toContain('no observations');
    });

    it('returns no missing_series for a key without +, whatever the response holds', async () => {
      serveRows([obs('USA.NGDP_RPCH.A', '2024')]);

      const { structured } = await call({ key: 'USA.NGDP_RPCH.A' });

      expect(structured).not.toHaveProperty('missing_series');
      expect(structured).not.toHaveProperty('missing_series_count');
    });

    it('never lists a series because last_n_observations selected', async () => {
      serveRows([
        obs('USA.NGDP_RPCH.A', '2023'),
        obs('GBR.NGDP_RPCH.A', '2023'),
        obs('USA.NGDP_RPCH.A', '2024'),
      ]);

      const { structured } = await call({ key: 'USA+GBR.NGDP_RPCH.A', last_n_observations: 1 });

      expect(structured.observations.map((row) => row.series_key).sort()).toEqual([
        'GBR.NGDP_RPCH.A',
        'USA.NGDP_RPCH.A',
      ]);
      expect(structured).not.toHaveProperty('missing_series');
    });

    it('still fails no_data unchanged when every requested series is missing', async () => {
      serveRows([]);

      const { response } = await call({ key: 'USA+ASM.NGDP_RPCH.A' });

      expect(contractError(response).data).toMatchObject({ reason: 'no_data' });
    });

    it('still fails no_data_in_range unchanged when the window excludes every series', async () => {
      serveRows([obs('USA.NGDP_RPCH.A', '2010'), obs('GBR.NGDP_RPCH.A', '2011')]);

      const { response } = await call({ key: 'USA+GBR+ASM.NGDP_RPCH.A', start_period: '2020' });

      expect(contractError(response).data).toMatchObject({
        reason: 'no_data_in_range',
        available_range: { first: '2010', last: '2011' },
      });
    });

    it('lists only genuinely missing series in a wide inline result', async () => {
      // GBR appears after USA's long history; ASM has no observations.
      const usa = Array.from({ length: 3_000 }, (_, period) =>
        obs('USA.NGDP_RPCH.A', `${1000 + period}`, period + 0.123456),
      );
      serveRows([...usa, obs('GBR.NGDP_RPCH.A', '3999')]);

      const { structured, text } = await call({ key: 'USA+GBR+ASM.NGDP_RPCH.A' });

      expect(structured.truncated).toBe(false);
      expect(structured.staged).toBe(false);
      expect(structured.observations.at(-1)?.series_key).toBe('GBR.NGDP_RPCH.A');
      expect(structured.missing_series).toEqual([
        { series_key: 'ASM.NGDP_RPCH.A', reason: 'no_data' },
      ]);
      expect(structured.missing_series_count).toBe(1);
      expect(text.split('\n')).toContain('| ASM.NGDP_RPCH.A | no_data | — |');
    });

    it('carries the fields on a staged result, in both channels', async () => {
      serveRows([obs('USA.NGDP_RPCH.A', '2024')]);
      const registerTable = vi.fn().mockResolvedValue({ tableName: 'x', rowCount: 1, columns: [] });
      (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-60', registerTable }),
      });

      const { structured, text } = await call({
        key: 'USA+ASM.NGDP_RPCH.A',
        output_mode: 'canvas',
      });

      expect(structured.staged).toBe(true);
      expect(structured.missing_series).toEqual([
        { series_key: 'ASM.NGDP_RPCH.A', reason: 'no_data' },
      ]);
      expect(structured.missing_series_count).toBe(1);
      expect(text.split('\n')).toContain('| ASM.NGDP_RPCH.A | no_data | — |');
      expect(registerTable).toHaveBeenCalledTimes(2);
    });

    it('renders both fields in format(), with the span of an in-range miss', () => {
      const [block] = formatResult({
        code_labels: [],
        dataflow_id: 'WEO',
        key: 'USA+VEN+ASM.PCPI.M',
        observations: [],
        series_attributes: { unit: null, scale: null, decimals: null },
        observation_count: 0,
        staged: false,
        truncated: false,
        source:
          'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
        missing_series: [
          {
            series_key: 'VEN.PCPI.M',
            reason: 'no_data_in_range',
            available_range: { first: '2011-M01', last: '2016-M12' },
          },
          { series_key: 'ASM.PCPI.M', reason: 'no_data' },
        ],
        missing_series_count: 2,
      });
      const text = (block as { text: string }).text;

      expect(text).toContain('| VEN.PCPI.M | no_data_in_range | 2011-M01 – 2016-M12 |');
      expect(text).toContain('| ASM.PCPI.M | no_data | — |');
    });

    // -----------------------------------------------------------------------
    // #91: the list is a page, and its inputs touch nothing else
    // -----------------------------------------------------------------------

    describe('#91 paging', () => {
      /** The issue's key: WEO answers it with USA alone (2026-12-15). */
      const ABSENT =
        'ASM AIA BMU VGB CYM COK CUB CUW FLK FRO GUF PYF GIB GRL GLP GUM GGY VAT IMN JEY PRK MTQ MYT MCO MSR NCL'.split(
          ' ',
        );
      const ISSUE_KEY = `USA+${ABSENT.join('+')}.NGDP_RPCH.A`;
      const PAGE_FIELDS = [
        'missing_series',
        'missing_series_count',
        'missing_series_next_offset',
        'missing_series_requested_limit',
        'missing_series_applied_limit',
      ];
      interface PageShape extends MissingShape {
        missing_series_next_offset?: number;
        notice?: string;
      }
      const page = async (input: { key: string } & Record<string, unknown>) => {
        const { response, text } = await call(input);
        expect(response.isError).toBeFalsy();
        return { structured: response.structuredContent as unknown as PageShape, text };
      };
      const countriesOf = (structured: MissingShape) =>
        structured.missing_series?.map((entry) => entry.series_key.split('.')[0]);

      it('returns the first 20 of 26 by default, and the offset of the rest, on both surfaces', async () => {
        serveRows([obs('USA.NGDP_RPCH.A', '2031')]);
        const { structured, text } = await page({ key: ISSUE_KEY, last_n_observations: 1 });

        expect(countriesOf(structured)).toEqual(ABSENT.slice(0, 20));
        expect(structured).toMatchObject({
          missing_series_count: 26,
          missing_series_next_offset: 20,
        });
        expect(text).toContain(
          '— entries 1–20 of 26, in key order (missing_series_offset=20 continues); the reason is',
        );
      });

      it('returns all 26 at missing_series_limit 26, with no next offset', async () => {
        serveRows([obs('USA.NGDP_RPCH.A', '2031')]);
        const { structured, text } = await page({ key: ISSUE_KEY, missing_series_limit: 26 });

        expect(countriesOf(structured)).toEqual(ABSENT);
        expect(structured).not.toHaveProperty('missing_series_next_offset');
        expect(structured).not.toHaveProperty('missing_series_requested_limit');
        expect(text).toContain('— 26, in key order; the reason is');
        expect(text).toContain('| NCL.NGDP_RPCH.A | no_data | — |');
      });

      it('returns the six from PRK at missing_series_offset 20', async () => {
        serveRows([obs('USA.NGDP_RPCH.A', '2031')]);
        const { structured, text } = await page({ key: ISSUE_KEY, missing_series_offset: 20 });

        expect(countriesOf(structured)).toEqual(['PRK', 'MTQ', 'MYT', 'MCO', 'MSR', 'NCL']);
        expect(structured.missing_series_count).toBe(26);
        expect(structured).not.toHaveProperty('missing_series_next_offset');
        expect(text).toContain('— entries 21–26 of 26, in key order; the reason is');
        expect(text).not.toContain('JEY.NGDP_RPCH.A');
      });

      it('walks the printed offsets to exactly the one full read, reasons and ranges included', async () => {
        // Every third economy has data before the window, so both reasons fall on every page.
        const early = ABSENT.filter((_, index) => index % 3 === 0);
        serveRows([
          ...early.flatMap((code) => [
            obs(`${code}.NGDP_RPCH.A`, '1994'),
            obs(`${code}.NGDP_RPCH.A`, '2025'),
          ]),
          obs('USA.NGDP_RPCH.A', '2031'),
        ]);
        const query = { key: ISSUE_KEY, start_period: '2030' };
        const whole = (await page({ ...query, missing_series_limit: 26 })).structured;

        const walked: NonNullable<MissingShape['missing_series']> = [];
        const sizes: number[] = [];
        for (let args: Record<string, unknown> = {}; ; ) {
          const { structured, text } = await page({ ...query, missing_series_limit: 7, ...args });
          walked.push(...(structured.missing_series ?? []));
          sizes.push(structured.missing_series?.length ?? 0);
          const printed = /missing_series_offset=(\d+) continues/.exec(text)?.[1];
          expect(printed).toBe(structured.missing_series_next_offset?.toString());
          if (!printed) break;
          args = { missing_series_offset: printed };
        }

        expect(sizes).toEqual([7, 7, 7, 5]);
        expect(walked).toEqual(whole.missing_series);
        expect(walked.filter((entry) => entry.reason === 'no_data_in_range')).toHaveLength(9);
        expect(walked[21]).toEqual({
          series_key: 'MTQ.NGDP_RPCH.A',
          reason: 'no_data_in_range',
          available_range: { first: '1994', last: '2025' },
        });
      });

      it('sends the same one data request whichever page it returns', async () => {
        serveRows([obs('USA.NGDP_RPCH.A', '2031')]);
        const requests = [];
        for (const missing_series_offset of [0, 20, 99]) {
          mockSvc.fetchData.mockClear();
          await page({ key: ISSUE_KEY, missing_series_offset });
          requests.push(mockSvc.fetchData.mock.calls.map((args) => args.slice(0, 6)));
        }

        expect(requests[0]).toHaveLength(1);
        expect(requests[1]).toEqual(requests[0]);
        expect(requests[2]).toEqual(requests[0]);
      });

      it('answers an offset past the end with an empty list, the full count, and a notice beside any other', async () => {
        serveRows([obs('USA.NGDP_RPCH.A', '2031')]);
        const key = ISSUE_KEY.replace('USA+', 'USA++');
        const { structured, text } = await page({ key, missing_series_offset: 26 });

        expect(structured).toMatchObject({ missing_series: [], missing_series_count: 26 });
        expect(structured).not.toHaveProperty('missing_series_next_offset');
        expect(structured.notice).toContain('position 1 (COUNTRY): 1 empty + member');
        expect(structured.notice).toContain(
          'missing_series_offset 26 is past the end of the 26 requested series with no observations; request a smaller offset to list them.',
        );
        expect(text).toContain(structured.notice);
        expect(text).toContain('— none of the 26 on this page');
        expect(text).not.toContain('| Series Key | Reason |');
      });

      it('leaves the last entry on the page at one before the end, with no notice', async () => {
        serveRows([obs('USA.NGDP_RPCH.A', '2031')]);
        const { structured, text } = await page({ key: ISSUE_KEY, missing_series_offset: 25 });

        expect(countriesOf(structured)).toEqual(['NCL']);
        expect(structured).not.toHaveProperty('notice');
        expect(text).toContain('— entry 26 of 26, in key order');
      });

      it('reduces a limit past 5,000, discloses it, and reaches the rest by offset', async () => {
        // 101 × 50 requested, one returned: 5,049 missing.
        const key = `${countries(101).join('+')}.${countries(50).join('+')}.A`;
        serveRows([obs('C00.C00.A', '2024')]);
        const first = await page({ key, missing_series_limit: 5_001 });
        const second = await page({
          key,
          missing_series_limit: 5_001,
          missing_series_offset: first.structured.missing_series_next_offset,
        });

        expect(first.structured.missing_series).toHaveLength(5_000);
        expect(first.structured).toMatchObject({
          missing_series_count: 5_049,
          missing_series_next_offset: 5_000,
          missing_series_requested_limit: 5_001,
          missing_series_applied_limit: 5_000,
        });
        // A bare applied_limit beside observations would read as a cut on them.
        expect(first.structured).not.toHaveProperty('applied_limit');
        expect(first.text).toContain(
          '— entries 1–5000 of 5049, in key order (missing_series_offset=5000 continues)',
        );
        expect(first.text).toContain('**missing_series_requested_limit:** 5001');
        expect(first.text).toContain('**missing_series_applied_limit:** 5000');
        const keys = [first, second].flatMap(
          ({ structured }) => structured.missing_series?.map((entry) => entry.series_key) ?? [],
        );
        expect(keys).toHaveLength(5_049);
        expect(new Set(keys).size).toBe(5_049);
        expect(keys[0]).toBe('C00.C01.A');
        expect(keys.at(-1)).toBe('C100.C49.A');
      });

      it('discloses a reduced limit that still held the whole list, and not one at the cap', async () => {
        serveRows([obs('USA.NGDP_RPCH.A', '2031')]);
        const past = await page({ key: ISSUE_KEY, missing_series_limit: 6_000 });
        const at = await page({ key: ISSUE_KEY, missing_series_limit: 5_000 });

        expect(past.structured).toMatchObject({
          missing_series_requested_limit: 6_000,
          missing_series_applied_limit: 5_000,
        });
        expect(past.structured.missing_series).toHaveLength(26);
        expect(past.text).toContain('— 26, in key order');
        expect(at.structured).not.toHaveProperty('missing_series_requested_limit');
      });

      it('logs the reduction once, and none at the cap', async () => {
        serveRows([obs('USA.NGDP_RPCH.A', '2031')]);
        const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
        for (const missing_series_limit of [5_001, 5_000]) {
          const input = { dataflow_id: 'WEO', key: ISSUE_KEY, missing_series_limit };
          await imfQueryDataset.handler(imfQueryDataset.input.parse(input), ctx);
        }

        expect(
          (ctx.log as MockContextLogger).calls.filter(
            (entry) => entry.msg === 'Count input reduced to its cap',
          ),
        ).toEqual([
          expect.objectContaining({
            data: { input: 'missing_series_limit', requested: 5_001, cap: 5_000 },
          }),
        ]);
      });

      it.each([
        ['a key without +', 'USA.NGDP_RPCH.A'],
        ['a + key with nothing missing', 'USA+GBR.NGDP_RPCH.A'],
      ])('returns none of the fields for %s, whatever the inputs', async (_, key) => {
        serveRows([obs('USA.NGDP_RPCH.A', '2024'), obs('GBR.NGDP_RPCH.A', '2024')]);
        const plain = await page({ key });
        const asked = await page({
          key,
          missing_series_limit: 6_000,
          missing_series_offset: 99,
        });

        for (const field of PAGE_FIELDS) expect(asked.structured).not.toHaveProperty(field);
        expect(asked.structured).toEqual(plain.structured);
        expect(asked.text).toBe(plain.text);
      });

      it.each(['', '   '])('reads a %j limit and offset as 20 and 0', async (blank) => {
        serveRows([obs('USA.NGDP_RPCH.A', '2031')]);
        const omitted = await page({ key: ISSUE_KEY });
        const sent = await page({
          key: ISSUE_KEY,
          missing_series_limit: blank,
          missing_series_offset: blank,
        });

        expect(sent).toEqual(omitted);
        expect(sent.structured.missing_series).toHaveLength(20);
      });

      it.each([
        ['missing_series_limit', 0, 'too_small'],
        ['missing_series_limit', -1, 'too_small'],
        ['missing_series_limit', 1.5, 'invalid_type'],
        ['missing_series_limit', 'all', 'invalid_type'],
        ['missing_series_offset', -1, 'too_small'],
        ['missing_series_offset', 1.5, 'invalid_type'],
      ])('rejects %s %j as %s before any upstream call', async (field, value, issueCode) => {
        const { response } = await call({ key: ISSUE_KEY, [field]: value });

        expect(contractError(response).data?.issues).toEqual([
          expect.objectContaining({ code: issueCode, path: [field] }),
        ]);
        expect(mockSvc.findDataflow).not.toHaveBeenCalled();
      });

      it('carries the same page staged as inline', async () => {
        serveRows([obs('USA.NGDP_RPCH.A', '2031')]);
        const query = { key: ISSUE_KEY, missing_series_limit: 4, missing_series_offset: 18 };
        const inline = await page(query);
        const registerTable = vi.fn().mockResolvedValue({ tableName: 'x', rowCount: 1 });
        (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
          acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-91', registerTable }),
        });
        const staged = await page({ ...query, output_mode: 'canvas' });

        expect(staged.structured.staged).toBe(true);
        expect(countriesOf(staged.structured)).toEqual(['IMN', 'JEY', 'PRK', 'MTQ']);
        for (const field of PAGE_FIELDS) {
          expect(staged.structured[field as keyof PageShape]).toEqual(
            inline.structured[field as keyof PageShape],
          );
        }
        expect(staged.text).toContain('— entries 19–22 of 26');
      });

      it.each([
        ['tables', null],
        ['fenced JSON', '/temporarily\nremoved'],
      ])(
        'never lets either input decide staging, at the exact threshold of a result rendered as %s',
        async (_, status) => {
          const acquire = vi.fn().mockResolvedValue({
            canvasId: 'canvas-91',
            registerTable: vi.fn().mockResolvedValue({ tableName: 'x', rowCount: 1 }),
          });
          (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({ acquire });
          const observations = Array.from({ length: 400 }, (_, index) => ({
            ...obs('USA.NGDP_RPCH.A', `${1600 + index}`),
            status: index === 0 ? status : null,
          }));
          serveRows(observations as ReturnType<typeof obs>[]);
          /** The dataflow name sits in the result's source line, so it sets the size to the character. */
          const placed = async (nameLength: number, input: Record<string, unknown> = {}) => {
            mockSvc.findDataflow.mockResolvedValue({
              ...MOCK_DATAFLOW,
              name: 'N'.repeat(nameLength),
            });
            const { response, structured } = await call({ key: ISSUE_KEY, ...input });
            expect(response.isError).toBeFalsy();
            return { response, staged: structured.staged };
          };

          // The longest name whose result stays inline.
          let inline = 1;
          let staged = 100_000;
          while (staged - inline > 1) {
            const middle = Math.floor((inline + staged) / 2);
            if ((await placed(middle)).staged) staged = middle;
            else inline = middle;
          }

          const inputs = [
            {},
            { missing_series_limit: 1 },
            { missing_series_limit: 26 },
            { missing_series_limit: 6_000 },
            { missing_series_offset: 20 },
            { missing_series_offset: 5_000 },
          ];
          for (const input of inputs) {
            expect((await placed(inline, input)).staged, JSON.stringify(input)).toBe(false);
            expect((await placed(staged, input)).staged, JSON.stringify(input)).toBe(true);
          }

          // With nothing missing the measure is the whole envelope, so the two sizes straddle 100,000.
          const whole = { key: 'USA.NGDP_RPCH.A' };
          const keyChars = (ISSUE_KEY.length - whole.key.length) * 2;
          const size = async (nameLength: number) =>
            envelopeChars((await placed(nameLength + keyChars / 2, whole)).response);
          expect(await size(inline)).toBeLessThanOrEqual(100_000);
          expect(await size(inline)).toBeGreaterThan(99_997);
        },
      );

      it('advertises both inputs and says what they leave alone', () => {
        const { missing_series_limit: limit, missing_series_offset: offset } = z.toJSONSchema(
          imfQueryDataset.input,
        ).properties as Record<string, z.core.JSONSchema.Schema>;

        expect(limit).toMatchObject({ type: 'integer', minimum: 1, default: 20 });
        expect(limit).not.toHaveProperty('maximum');
        expect(limit?.description).toContain('a larger value returns 5,000 and echoes');
        expect(offset).toMatchObject({ type: 'integer', minimum: 0, default: 0 });
        expect(imfQueryDataset.description).toContain(
          'stages results over 100,000 serialized characters, not counting missing_series,',
        );
      });

      it('with IMF_CLAMP_LIMITS=false advertises and enforces 5,000, and promises no reduction', async () => {
        vi.resetModules();
        vi.stubEnv('IMF_CLAMP_LIMITS', 'false');
        try {
          const { imfQueryDataset: strict } = await import(
            '@/mcp-server/tools/definitions/imf-query-dataset.tool.js'
          );
          const limit = z.toJSONSchema(strict.input).properties
            ?.missing_series_limit as z.core.JSONSchema.Schema;
          const base = { dataflow_id: 'WEO', key: ISSUE_KEY };

          expect(limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 5_000, default: 20 });
          expect(limit.description).toContain('from 1 to 5,000');
          expect(limit.description).not.toContain('missing_series_requested_limit');
          expect(
            strict.input.parse({ ...base, missing_series_limit: 5_000 }).missing_series_limit,
          ).toBe(5_000);
          const response = await runToolContract(strict, { ...base, missing_series_limit: 5_001 });
          expect(contractError(response).data?.issues).toEqual([
            expect.objectContaining({ code: 'too_big', path: ['missing_series_limit'] }),
          ]);
        } finally {
          vi.unstubAllEnvs();
          vi.resetModules();
        }
      });
    });
  });

  // -------------------------------------------------------------------------
  // #62: a failed attribute recovery is disclosed, not read as no unit
  // -------------------------------------------------------------------------

  describe('#62 unresolved_attributes', () => {
    const NULL_ATTRS = { unit: null, scale: '0', decimals: 3 };

    /** The service result for WEO `USA.NGDPD+NGDP_RPCH.A` whose recovery probe failed. */
    const unrecovered = (
      unresolved: Record<string, unknown> | undefined,
      observations = TWO_SERIES_RESULT.observations,
    ) => ({
      ...TWO_SERIES_RESULT,
      observations,
      seriesAttributes: NULL_ATTRS,
      seriesAttributesByKey: { 'USA.NGDPD.A': NULL_ATTRS, 'USA.NGDP_RPCH.A': NULL_ATTRS },
      ...(unresolved ? { unresolvedAttributes: unresolved } : {}),
    });

    const WIDENED = {
      concepts: ['unit'],
      widenedKey: 'USA.NGDPD+NGDP_RPCH.*',
      widenedDimension: 'FREQUENCY',
    };

    interface UnresolvedShape {
      observations: unknown[];
      staged: boolean;
      truncated: boolean;
      unresolved_attributes?: { concepts: string[]; series_count: number; guidance: string };
    }

    const call = async (input: Record<string, unknown> = {}) => {
      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'WEO',
        key: 'USA.NGDPD+NGDP_RPCH.A',
        ...input,
      });
      return {
        structured: response.structuredContent as UnresolvedShape,
        text: (response.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n'),
      };
    };

    it('names the unrecovered attributes, the series left null, and the widened key on both channels', async () => {
      mockSvc.fetchData.mockResolvedValue(unrecovered(WIDENED));

      const { structured, text } = await call();
      const disclosure = structured.unresolved_attributes;

      expect(structured.observations).toEqual(TWO_SERIES_RESULT.observations);
      expect(disclosure?.concepts).toEqual(['unit']);
      expect(disclosure?.series_count).toBe(2);
      expect(disclosure?.guidance).toContain('USA.NGDPD+NGDP_RPCH.*');
      expect(disclosure?.guidance).toContain('FREQUENCY');
      expect(disclosure?.guidance).toMatch(/retry/i);
      expect(text).toContain(disclosure!.guidance);
      expect(text).toMatch(/\*\*Attributes not recovered:\*\* unit\b/);
    });

    it('counts only the series a listed attribute is still null on', async () => {
      mockSvc.fetchData.mockResolvedValue({
        ...unrecovered(WIDENED),
        seriesAttributesByKey: { 'USA.NGDPD.A': NGDPD_ATTRS, 'USA.NGDP_RPCH.A': NULL_ATTRS },
      });

      const { structured } = await call();

      expect(structured.unresolved_attributes?.series_count).toBe(1);
    });

    it('names no key when the probe could not build one', async () => {
      mockSvc.fetchData.mockResolvedValue(unrecovered({ concepts: ['unit', 'scale'] }));

      const { structured, text } = await call();
      const disclosure = structured.unresolved_attributes;

      expect(disclosure?.concepts).toEqual(['unit', 'scale']);
      expect(disclosure?.guidance).toMatch(/retry/i);
      expect(disclosure?.guidance).not.toContain('USA.NGDPD+NGDP_RPCH');
      expect(text).toContain(disclosure!.guidance);
      expect(text).toContain('unit, scale');
    });

    it('stays absent when the service reports nothing unresolved', async () => {
      mockSvc.fetchData.mockResolvedValue(unrecovered(undefined));

      const { structured, text } = await call();

      expect(structured).not.toHaveProperty('unresolved_attributes');
      expect(text).not.toContain('not recovered');
    });

    it('carries the disclosure on a staged result, in both channels', async () => {
      mockSvc.fetchData.mockResolvedValue(unrecovered(WIDENED));
      const registerTable = vi.fn().mockResolvedValue({ tableName: 'x', rowCount: 4, columns: [] });
      (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-62', registerTable }),
      });

      const { structured, text } = await call({ output_mode: 'canvas' });

      expect(structured.staged).toBe(true);
      expect(structured.unresolved_attributes?.series_count).toBe(2);
      expect(text).toContain(structured.unresolved_attributes!.guidance);
    });

    it('carries the disclosure on a wide inline result in both channels', async () => {
      const observations = Array.from({ length: 3_000 }, (_, period) => ({
        series_key: period % 2 === 0 ? 'USA.NGDPD.A' : 'USA.NGDP_RPCH.A',
        time_period: `${1000 + Math.floor(period / 2)}`,
        value: period + 0.123456,
        status: null,
      }));
      mockSvc.fetchData.mockResolvedValue(unrecovered(WIDENED, observations));

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'WEO',
        key: 'USA.NGDPD+NGDP_RPCH.A',
      });
      const structured = response.structuredContent as UnresolvedShape;
      const text = (response.content as Array<{ text?: string }>)
        .map((b) => b.text ?? '')
        .join('\n');

      expect(structured).toMatchObject({ staged: false, truncated: false });
      expect(structured.unresolved_attributes?.series_count).toBe(2);
      expect(text).toContain(structured.unresolved_attributes!.guidance);
    });
  });

  // -------------------------------------------------------------------------
  // Shared by #61 and #64: reading the rendered series-attribute table
  // -------------------------------------------------------------------------

  interface AttributeEntry {
    decimals: number | null;
    reference_period?: string;
    scale: string | null;
    series_key: string;
    unit: string | null;
  }

  /** The text of every block a contract call returned, joined. */
  const textOf = (response: Awaited<ReturnType<typeof runToolContract>>) =>
    (response.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n');

  /** The rendered series-attribute block: its heading line, column names, and rows of cells. */
  const attributeTable = (text: string) => {
    const lines = text.split('\n');
    const start = lines.findIndex((line) => line.startsWith('**Series attributes**'));
    if (start < 0) return;
    const tableLines: string[] = [];
    for (const line of lines.slice(start + 1)) {
      if (line === '' && tableLines.length === 0) continue;
      if (!line.startsWith('|')) break;
      tableLines.push(line);
    }
    const [header = '', , ...rows] = tableLines;
    return { heading: lines[start] ?? '', columns: rowCells(header), rows: rows.map(rowCells) };
  };

  /** Each rendered series key → the unescaped attribute cells of the row naming it. */
  const cellsByKey = (text: string) => {
    const table = attributeTable(text);
    const byKey = new Map<string, string[]>();
    for (const row of table?.rows ?? []) {
      const keys = (row.at(-1) ?? '').split(', ');
      for (const key of keys) {
        expect(byKey.has(key), `${key} rendered twice`).toBe(false);
        byKey.set(
          key.replace(/\\(.)/g, '$1'),
          row.slice(0, -1).map((cell) => cell.replace(/\\(.)/g, '$1')),
        );
      }
    }
    return byKey;
  };

  /** A five-position CPI-shaped structure whose empty codelists let any code through. */
  const serveCpiStructure = () =>
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dataflowId: 'CPI',
      keyFormat: 'COUNTRY.INDEX_TYPE.COICOP_1999.TYPE_OF_TRANSFORMATION.FREQUENCY',
      dimensions: [
        'COUNTRY',
        'INDEX_TYPE',
        'COICOP_1999',
        'TYPE_OF_TRANSFORMATION',
        'FREQUENCY',
      ].map((id, position) => ({ id, name: id, position, codelist: [] })),
    });

  /** One observation per series, each series with its own attributes. */
  const serveSeries = (
    entries: AttributeEntry[],
    observation: (entry: AttributeEntry, index: number) => Record<string, unknown> = () => ({}),
  ) => {
    const byKey = Object.fromEntries(
      entries.map(({ series_key, ...attrs }) => [series_key, attrs]),
    );
    mockSvc.fetchData.mockResolvedValue({
      ...MOCK_QUERY_RESULT,
      observations: entries.map((entry, index) => ({
        series_key: entry.series_key,
        time_period: '2024',
        value: index + 0.5,
        status: null,
        ...observation(entry, index),
      })),
      seriesAttributes: byKey[entries[0]!.series_key],
      seriesAttributesByKey: byKey,
    });
  };

  // -------------------------------------------------------------------------
  // #61: content[] carries every series' unit, scale, and decimals
  // -------------------------------------------------------------------------

  describe('#61 series attributes in content[]', () => {
    const REPRO_COUNTRIES = ['USA', 'GBR', 'DEU', 'FRA', 'CAN', 'AUS', 'JPN', 'CHN', 'IND', 'BRA'];

    /** WEO's two indicators per country: the dollar level at 10^9, the growth rate at units. */
    const weoEntries = (countries: string[]): AttributeEntry[] =>
      countries.flatMap((country) => [
        { series_key: `${country}.NGDPD.A`, unit: 'USD', scale: '9', decimals: 3 },
        { series_key: `${country}.NGDP_RPCH.A`, unit: 'PT', scale: '0', decimals: 3 },
      ]);

    it('renders all 22 series of a + key beside their own unit, scale, and decimals', async () => {
      const entries = weoEntries([...REPRO_COUNTRIES, 'MEX']);
      serveSeries(entries);

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'WEO',
        key: `${[...REPRO_COUNTRIES, 'MEX'].join('+')}.NGDPD+NGDP_RPCH.A`,
        end_period: '2024',
        last_n_observations: 1,
      });
      const text = textOf(response);
      const byKey = cellsByKey(text);

      expect(response.structuredContent).toMatchObject({ staged: false, truncated: false });
      expect(byKey.size).toBe(22);
      for (const entry of entries) {
        expect(byKey.get(entry.series_key)).toEqual(
          entry.unit === 'USD'
            ? ['USD', 'published in units of 10^9', '3']
            : ['PT', 'published in units', '3'],
        );
      }
      expect(byKey.has('USA.NGDPD.A')).toBe(true);
      expect(text).not.toMatch(/\d+ of \d+ series/);
      // One row per distinct combination, in order of first appearance.
      expect(attributeTable(text)?.rows).toHaveLength(2);
      expect(attributeTable(text)?.columns).toEqual(['Unit', 'Scale', 'Decimals', 'Series']);
    });

    it('renders every one of 420 series with all observations inline', async () => {
      const countries = Array.from({ length: 210 }, (_, i) => `C${String(i).padStart(2, '0')}`);
      serveSeries(weoEntries(countries));

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'WEO',
        key: '*.NGDPD+NGDP_RPCH.A',
        end_period: '2024',
        last_n_observations: 1,
      });
      const structured = response.structuredContent as {
        observations: unknown[];
        series_metadata: AttributeEntry[];
        truncated: boolean;
      };

      expect(structured.truncated).toBe(false);
      expect(structured.observations).toHaveLength(420);
      expect(cellsByKey(textOf(response)).size).toBe(420);
    });

    it('renders a null fact as — in its row rather than dropping it', () => {
      const [block] = formatResult({
        code_labels: [],
        dataflow_id: 'WEO',
        key: 'USA.NGDPD+NGDP_RPCH.A',
        observations: [],
        series_attributes: { unit: null, scale: null, decimals: null },
        series_metadata: [
          { series_key: 'USA.NGDPD.A', unit: null, scale: null, decimals: null },
          { series_key: 'USA.NGDP_RPCH.A', unit: 'PT', scale: '0', decimals: 1 },
        ],
        observation_count: 0,
        staged: false,
        truncated: false,
        source:
          'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
      });

      expect(cellsByKey((block as { text: string }).text).get('USA.NGDPD.A')).toEqual([
        '—',
        '—',
        '—',
      ]);
    });

    it('sets the observation-count line apart from the attribute table it follows', () => {
      const text = (
        formatResult({
          code_labels: [],
          dataflow_id: 'WEO',
          key: 'USA.NGDPD+NGDP_RPCH.A',
          observations: [],
          series_attributes: { unit: null, scale: null, decimals: null },
          series_metadata: [
            { series_key: 'USA.NGDPD.A', unit: null, scale: null, decimals: null },
            { series_key: 'USA.NGDP_RPCH.A', unit: 'PT', scale: '0', decimals: 1 },
          ],
          observation_count: 0,
          staged: false,
          truncated: false,
          source:
            'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
        })[0] as { text: string }
      ).text;
      const lines = text.split('\n');
      const at = lines.findIndex((line) => line.startsWith('**Observations:**'));

      // GFM reads a line straight after a table as one more row of it.
      expect(lines[at - 2]).toBe('| PT | published in units | 1 | USA.NGDP_RPCH.A |');
      expect(lines[at - 1]).toBe('');
      expect(lines[at]).toBe('**Observations:** 0 | **Staged:** false | **Truncated:** false');
    });

    /**
     * `count` series whose full rendering does not fit beside their metadata: a
     * PI-shaped `*` key with one observation per series and five attribute
     * combinations, so the grouped table stays short while the key list is long.
     */
    const overflowingEntries = (count: number): AttributeEntry[] =>
      Array.from({ length: count }, (_, i) => ({
        series_key: `C${String(i).padStart(4, '0')}.PPI.IX.M`,
        unit: i % 5 === 0 ? null : 'IX',
        scale: '0',
        decimals: i % 5,
      }));

    it('names imf_dataframe_query and the staged table in a staged fallback', async () => {
      serveSeries(overflowingEntries(1_250));
      const registerTable = vi.fn().mockResolvedValue({ tableName: 'x', rowCount: 1, columns: [] });
      (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-61', registerTable }),
      });

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'WEO',
        key: '*.NGDPD.A',
        last_n_observations: 1,
      });
      const structured = response.structuredContent as { staged: boolean; table_name: string };
      const heading = attributeTable(textOf(response))?.heading ?? '';

      expect(structured.staged).toBe(true);
      expect(heading).toContain('20 of 1250 series shown');
      expect(heading).toContain('imf_dataframe_query');
      expect(heading).toContain(structured.table_name);
      expect(heading).not.toContain('structuredContent');
      expect(envelopeChars(response)).toBeLessThanOrEqual(100_000);
    });

    it('preserves a long dimension id and period label in the composed notice', async () => {
      mockSvc.fetchDataflowStructure.mockResolvedValue({
        ...MOCK_STRUCTURE,
        dimensions: MOCK_STRUCTURE.dimensions.map((dimension, index) =>
          index === 1 ? { ...dimension, id: `INDICATOR_${'X'.repeat(60)}` } : dimension,
        ),
      });
      const label = `2023-W07-${'Y'.repeat(60)}`;
      mockSvc.fetchData.mockResolvedValue({
        ...MOCK_QUERY_RESULT,
        observations: [
          { series_key: 'USA.NGDP_RPCH.A', time_period: label, value: 1, status: null },
          { series_key: 'USA.NGDP_RPCH.A', time_period: '2023', value: 2, status: null },
        ],
      });

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'WEO',
        key: 'USA.NGDP_RPCH+NGDP_RPCH.A',
        end_period: '2023',
      });
      const notice = (response.structuredContent as { notice?: string }).notice ?? '';

      expect(notice).toContain(`position 2 (INDICATOR_${'X'.repeat(60)}): 1 duplicate + member`);
      expect(notice).toContain(`(${label})`);
      expect(textOf(response)).toContain(notice);
      // structuredContent keeps the label whole on the observation itself.
      expect(
        (response.structuredContent as { observations: Array<{ time_period: string }> })
          .observations[0]?.time_period,
      ).toBe(label);
    });
  });

  // -------------------------------------------------------------------------
  // #76: a staged result carries a preview bounded by count, never by characters
  // -------------------------------------------------------------------------

  it.each(['**GDP**', '&amp;', '[GDP](https://example.invalid/gdp)'])(
    'preserves the literal IMF code label %s in both response surfaces',
    async (name) => {
      mockSvc.fetchDataflowStructure.mockResolvedValue({
        ...MOCK_STRUCTURE,
        dimensions: MOCK_STRUCTURE.dimensions.map((dimension, index) =>
          index === 0 ? { ...dimension, codelist: [{ id: 'USA', name }] } : dimension,
        ),
      });
      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'FM',
        key: 'USA.NGDP_RPCH.A',
      });
      const match = textOf(response).match(/```json\n([\s\S]+)\n```/);
      expect(match?.[1]).toBeDefined();
      const label = { code: 'USA', dimension: 'COUNTRY', name };
      expect(JSON.parse(match?.[1] ?? '{}').code_labels).toContainEqual(label);
      expect(textOf(response)).toContain('Value (base units)');
      expect(response.structuredContent).toMatchObject({
        code_labels: expect.arrayContaining([label]),
      });
    },
  );

  describe('#76 staged previews', () => {
    interface StagedShape {
      canvas_id: string;
      code_labels: Array<{ code: string; dimension: string; name: string | null }>;
      codes_table_name: string;
      notice?: string;
      observation_count: number;
      observations: Array<{ series_key: string; time_period: string; value: number | null }>;
      retrieval_guidance: string;
      series_attributes: Omit<AttributeEntry, 'series_key'>;
      series_count?: number;
      series_metadata?: AttributeEntry[];
      staged: boolean;
      table_name: string;
      truncated: boolean;
    }

    /** The retrieval guidance every staged result carried before #76, word for word. */
    const STAGE_GUIDANCE =
      'The complete result is staged on DataCanvas. Call imf_dataframe_describe with canvas_id first to inspect tables and columns, then call imf_dataframe_query with canvas_id and SQL against table_name.';

    /**
     * The query the guidance of a cut list prints, for one staged table. Its
     * ORDER BY gives imf_dataframe_query a stable order to page it in.
     */
    const distinctQuery = (tableName: string) =>
      `SELECT DISTINCT series_key, unit, scale, decimals, series_reference_period FROM ${tableName} ORDER BY series_key`;

    /**
     * Each series' own attributes, varied on every axis (a reference period on
     * every other series) so an entry can only equal its own series' rows.
     */
    const attrsOf = (seriesKey: string): Omit<AttributeEntry, 'series_key'> => {
      const n = Number(seriesKey.slice(1, 5));
      return {
        unit: n % 3 === 0 ? null : `U${n % 7}`,
        scale: String(n % 4),
        decimals: n % 5 === 0 ? null : n % 3,
        ...(n % 2 === 0 ? { reference_period: `${2000 + (n % 11)}A` } : {}),
      };
    };

    /**
     * `count` series of `periods` rows each, all of a series' rows together
     * (`series`) or all of a period's (`period`, the shape a time-sorted
     * `*` key arrives in).
     */
    const fixture = (
      count: number,
      periods: number,
      layout: 'series' | 'period',
      indicator = 'NGDPD',
    ) => {
      const keys = Array.from(
        { length: count },
        (_, i) => `C${String(i).padStart(4, '0')}.${indicator}.A`,
      );
      const row = (s: number, p: number) => ({
        series_key: keys[s]!,
        time_period: `${2000 + p}`,
        value: p * 1_000 + s + 0.25,
        status: null,
      });
      return layout === 'series'
        ? keys.flatMap((_, s) => Array.from({ length: periods }, (_, p) => row(s, p)))
        : Array.from({ length: periods }, (_, p) => keys.map((_, s) => row(s, p))).flat();
    };

    type Row = ReturnType<typeof fixture>[number];

    const serve = (observations: Row[]) => {
      const keys = [...new Set(observations.map((obs) => obs.series_key))];
      mockSvc.fetchData.mockResolvedValue({
        ...MOCK_QUERY_RESULT,
        observations,
        seriesAttributes: attrsOf(keys[0]!),
        seriesAttributesByKey: Object.fromEntries(keys.map((key) => [key, attrsOf(key)])),
      });
    };

    /** A canvas whose registrations record the rows they staged. */
    const mockCanvas = () => {
      const registered: Array<Array<Record<string, unknown>>> = [];
      const registerTable = vi.fn(
        async (tableName: string, rows: Array<Record<string, unknown>>) => {
          registered.push(rows);
          return { tableName, rowCount: rows.length, columns: [] };
        },
      );
      (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-76', registerTable }),
      });
      return registered;
    };

    const stage = async (input: Record<string, unknown> = {}, tenantId?: string) => {
      const response = await runToolContract(
        imfQueryDataset,
        { dataflow_id: 'FM', key: '*.NGDPD.A', ...input },
        tenantId ? { context: { tenantId } } : undefined,
      );
      return {
        response,
        structured: response.structuredContent as StagedShape,
        text: textOf(response),
      };
    };

    /** The rendered observation table, as `[series_key, time_period]` per row. */
    const renderedRows = (text: string) => {
      const lines = text.split('\n');
      const header = lines.findIndex((line) => line.startsWith('| Series Key | Time Period |'));
      if (header < 0) return [];
      const rows: string[][] = [];
      for (const line of lines.slice(header + 2)) {
        if (!line.startsWith('|')) break;
        rows.push(rowCells(line).slice(0, 2));
      }
      return rows;
    };

    /** The first 20 distinct series of `observations`, in order of first appearance. */
    const firstTwenty = (observations: Row[]) =>
      [...new Set(observations.map((obs) => obs.series_key))].slice(0, 20);

    /**
     * Holds on every staged result: the entries are the first series in result
     * order, `series_attributes` is entry 0, every inline row has its entry, the
     * full result was registered, and `content[]` carries the same rows and keys.
     */
    const expectStagedPreview = (
      observations: Row[],
      { structured, text }: { structured: StagedShape; text: string },
      registered: Array<Array<Record<string, unknown>>>,
    ) => {
      expect(structured.staged).toBe(true);
      expect(structured.observation_count).toBe(observations.length);
      expect(registered).toHaveLength(2);
      expect(registered[0]?.map((row) => [row.series_key, row.time_period])).toEqual(
        observations.map((obs) => [obs.series_key, obs.time_period]),
      );
      expect(renderedRows(text)).toEqual(
        structured.observations.map((obs) => [obs.series_key, obs.time_period]),
      );
      if (!structured.series_metadata) return;
      const listed = firstTwenty(observations);
      expect(structured.series_metadata).toEqual(
        listed.map((key) => ({ series_key: key, ...attrsOf(key) })),
      );
      expect(structured.series_attributes).toEqual(attrsOf(listed[0]!));
      for (const obs of structured.observations) {
        expect(listed).toContain(obs.series_key);
      }
      expect([...cellsByKey(text).keys()].sort()).toEqual([...listed].sort());
    };

    it.each([
      // label, series, rows per series, layout, inline rows, truncated, series_count
      ['one series at the 100-row cap', 1, 100, 'series', 100, false, undefined],
      ['one series one row past the cap', 1, 101, 'series', 100, true, undefined],
      ['20 series, one row each', 20, 1, 'period', 20, false, undefined],
      ['21 series, one row each', 21, 1, 'period', 20, true, 21],
      ['20 series past the row cap', 20, 6, 'series', 100, true, undefined],
      ['21 series whose 21st starts at row 80', 21, 4, 'series', 80, true, 21],
      ['21 series whose 21st starts at row 100', 21, 5, 'series', 100, true, 21],
    ] as const)(
      'previews %s: the first rows in result order, stopping before an unlisted series',
      async (_label, count, periods, layout, inline, truncated, seriesCount) => {
        const rows = fixture(count, periods, layout);
        for (const observations of [rows, rows.toReversed()]) {
          serve(observations);
          const registered = mockCanvas();

          const call = await stage({ output_mode: 'canvas' });
          const { structured, text } = call;

          expectStagedPreview(observations, call, registered);
          expect(structured.observations).toEqual(observations.slice(0, inline));
          expect(structured.truncated).toBe(truncated);
          if (count === 1) expect(structured).not.toHaveProperty('series_metadata');
          else expect(structured.series_metadata).toHaveLength(Math.min(count, 20));
          if (seriesCount === undefined) {
            expect(structured).not.toHaveProperty('series_count');
            expect(structured.retrieval_guidance).toContain(STAGE_GUIDANCE);
            expect(structured.retrieval_guidance).toContain(structured.codes_table_name);
            expect(text).not.toMatch(/\d+ of \d+ series shown/);
          } else {
            expect(structured.series_count).toBe(seriesCount);
            expect(structured.retrieval_guidance).toContain(STAGE_GUIDANCE);
            expect(structured.retrieval_guidance).toContain(`first 20 of ${seriesCount} series`);
            expect(structured.retrieval_guidance).toContain(distinctQuery(structured.table_name));
            expect(text).toContain(structured.retrieval_guidance);
            const heading = attributeTable(text)?.heading ?? '';
            expect(heading).toContain(`20 of ${seriesCount} series shown`);
            expect(heading).toContain(structured.table_name);
          }
        }
      },
    );

    it('lists the first 20 of 210 series on an automatic spill and ends the preview before the 21st', async () => {
      // Time-sorted across 210 series, with one label the range filter cannot read.
      const observations = [
        ...fixture(210, 4, 'period', 'INDICATOR_WITH_A_LONG_IDENTIFIER'),
        {
          series_key: 'C0000.INDICATOR_WITH_A_LONG_IDENTIFIER.A',
          time_period: '2023-X07',
          value: 999.123456,
          status: null,
        },
      ];
      serve(observations);
      const registered = mockCanvas();

      const call = await stage({ key: '*.INDICATOR_WITH_A_LONG_IDENTIFIER.A', end_period: '2023' });
      const { structured, text } = call;

      expectStagedPreview(observations, call, registered);
      expect(structured).toMatchObject({
        observation_count: 841,
        truncated: true,
        series_count: 210,
      });
      expect(structured.series_metadata).toHaveLength(20);
      expect(structured.observations).toEqual(observations.slice(0, 20));
      expect(structured.retrieval_guidance).toContain('imf_dataframe_describe');
      expect(structured.retrieval_guidance).toContain(distinctQuery(structured.table_name));
      expect(structured.notice).toContain('2023-X07');
      expect(text).toContain(structured.retrieval_guidance);
      expect(text).toContain(structured.notice);
      expect(attributeTable(text)?.heading).toContain('20 of 210 series shown');
    });

    it.each(['auto', 'canvas'] as const)(
      'stages, with output_mode %s, a key whose full series metadata alone would overflow the budget',
      async (outputMode) => {
        // WEO `*.*.A` with last_n_observations: 1 has this shape: one row per series.
        const observations = fixture(1_200, 1, 'period', 'LONG_INDICATOR_'.repeat(8));
        serve(observations);
        const registered = mockCanvas();

        const call = await stage({ output_mode: outputMode });
        const { response, structured } = call;

        expect(response.isError).toBeFalsy();
        expectStagedPreview(observations, call, registered);
        expect(structured).toMatchObject({ truncated: true, series_count: 1_200 });
        expect(structured.series_metadata).toHaveLength(20);
        expect(structured.observations).toEqual(observations.slice(0, 20));
        expect(structured.retrieval_guidance).toContain(distinctQuery(structured.table_name));
      },
    );

    it('advertises series_count as optional and labels for a staged preview', () => {
      const schema = z.toJSONSchema(imfQueryDataset.output) as {
        properties: Record<string, JsonSchemaNode>;
        required?: string[];
      };
      const reasons = imfQueryDataset.errors?.map((entry) => entry.reason);

      expect(schema.properties.series_count?.description).toMatch(/present only/i);
      expect(schema.properties.series_count?.description).toContain(
        `${distinctQuery('<table_name>')} returns the attributes of every one.`,
      );
      expect(schema.required ?? []).not.toContain('series_count');
      expect(reasons).not.toContain('response_too_large');
      expect(schema.properties.code_labels?.description).toContain('preview series');
    });

    describe('on a DuckDB canvas', () => {
      let canvas: DataCanvas;

      beforeEach(() => {
        const provider = new DuckdbProvider({
          defaultRowLimit: 10_000,
          exportRootPath: '.canvas-exports',
          memoryLimitMb: 128,
          schemaSniffRows: 100,
        });
        canvas = new DataCanvas(
          provider,
          new CanvasRegistry(provider, {
            absoluteCapMs: 60_000,
            maxCanvasesPerTenant: 10,
            sweeperIntervalMs: 0,
            ttlMs: 60_000,
          }),
        );
        (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue(canvas);
      });

      afterEach(async () => {
        await canvas.shutdown(createMockContext({ tenantId: 'test' }));
      });

      it('keeps every series reachable: series_count is the table’s, and the printed query returns each entry', async () => {
        serve(fixture(45, 3, 'period'));

        const { structured } = await stage({ output_mode: 'canvas' }, 'test');
        const instance = await canvas.acquire(
          structured.canvas_id,
          createMockContext({ tenantId: 'test' }),
        );
        const {
          rows: [counted],
        } = await instance.query(
          `SELECT COUNT(DISTINCT series_key) AS n FROM ${structured.table_name}`,
        );
        const printed = /SELECT DISTINCT .+? FROM imf_[0-9a-f]{8}(?: ORDER BY \w+)?/.exec(
          structured.retrieval_guidance,
        )?.[0];

        expect(structured.series_count).toBe(45);
        expect(Number(counted?.n)).toBe(structured.series_count);
        expect(printed).toBe(distinctQuery(structured.table_name));

        const { rows } = await instance.query(printed ?? '');
        const byKey = new Map(rows.map((row) => [row.series_key, row]));
        expect(rows).toHaveLength(45);
        // An order imf_dataframe_query can page with LIMIT/OFFSET.
        expect(rows.map((row) => row.series_key)).toEqual(
          Array.from({ length: 45 }, (_, i) => `C${String(i).padStart(4, '0')}.NGDPD.A`),
        );
        expect(structured.series_metadata).toHaveLength(20);
        for (const entry of structured.series_metadata ?? []) {
          expect(byKey.get(entry.series_key)).toEqual({
            series_key: entry.series_key,
            unit: entry.unit,
            scale: entry.scale,
            decimals: entry.decimals,
            series_reference_period: entry.reference_period ?? null,
          });
        }
      });

      it('#80 stages the full lookup, joins without duplicate observations, and previews only selected labels', async () => {
        serve(fixture(25, 2, 'period'));
        mockSvc.fetchDataflowStructure.mockResolvedValue({
          ...MOCK_STRUCTURE,
          dimensions: [
            {
              ...MOCK_STRUCTURE.dimensions[0],
              codelist: [
                { id: 'C0000', name: 'Economy zero' },
                { id: 'C0024', name: 'Economy twenty-four' },
              ],
            },
            MOCK_STRUCTURE.dimensions[1],
            { ...MOCK_STRUCTURE.dimensions[2], codelist: [{ id: 'A', name: 'Annual' }] },
          ],
        });
        const { structured, text } = await stage({ key: '*.*.A', output_mode: 'canvas' }, 'test');
        const instance = await canvas.acquire(
          structured.canvas_id,
          createMockContext({ tenantId: 'test' }),
        );
        const joined = await instance.query(
          `SELECT o.series_key, c.name FROM ${structured.table_name} AS o LEFT JOIN ${structured.codes_table_name} AS c ON c.dimension = 'COUNTRY' AND c.code = split_part(o.series_key, '.', 1) ORDER BY o.series_key, o.time_period`,
        );
        expect(joined.rows).toHaveLength(50);
        expect(joined.rows[0]).toEqual({ series_key: 'C0000.NGDPD.A', name: 'Economy zero' });
        expect(joined.rows[2]).toEqual({ series_key: 'C0001.NGDPD.A', name: null });
        expect(joined.rows.at(-1)).toEqual({
          series_key: 'C0024.NGDPD.A',
          name: 'Economy twenty-four',
        });
        expect(
          structured.code_labels.filter((entry) => entry.dimension === 'COUNTRY'),
        ).toHaveLength(20);
        expect(structured.code_labels.some((entry) => entry.code === 'C0024')).toBe(false);
        expect(text).toContain('| COUNTRY | C0000 | Economy zero |');
        expect(text).not.toContain('Economy twenty-four');
        expect(text).toContain(structured.codes_table_name);
      });

      it.each(['registration failure', 'cancellation'] as const)(
        '#80 reclaims committed tables after %s',
        async (failure) => {
          const controller = new AbortController();
          const ctx = createMockContext({
            tenantId: 'test',
            signal: controller.signal,
            errors: imfQueryDataset.errors,
          });
          const instance = await canvas.acquire(undefined, ctx);
          await instance.registerTable('existing', [{ untouched: 1 }]);
          const failureReason = new Error(failure);
          vi.spyOn(canvas, 'acquire').mockResolvedValue(instance);
          const originalRegister = instance.registerTable.bind(instance);
          vi.spyOn(instance, 'registerTable').mockImplementation(async (name, rows, options) => {
            if (failure === 'registration failure' && name.endsWith('_codes')) throw failureReason;
            const table = await originalRegister(name, rows, options);
            if (failure === 'cancellation' && name.endsWith('_codes'))
              controller.abort(failureReason);
            return table;
          });
          serve(fixture(2, 2, 'period'));
          const input = imfQueryDataset.input.parse({
            dataflow_id: 'WEO',
            key: '*.*.A',
            output_mode: 'canvas',
            canvas_id: instance.canvasId,
          });
          await expect(imfQueryDataset.handler(input, ctx)).rejects.toBe(failureReason);
          expect((await instance.describe()).map((table) => table.name)).toEqual(['existing']);
        },
      );
    });
  });

  describe('#74 the order observations follow', () => {
    it('states the order on observations as the dates each period spans, earliest first', () => {
      const schema = z.toJSONSchema(imfQueryDataset.output) as {
        properties: Record<string, JsonSchemaNode>;
      };
      const description = schema.properties.observations?.description ?? '';

      expect(description).toContain('dates each period spans');
      expect(description).toContain('earliest');
      expect(description).not.toContain('oldest period first');
    });
  });

  // -------------------------------------------------------------------------
  // #75: a canvas the result cannot be staged on fails with this tool's own
  // recovery, and an auto-mode call at the canvas cap returns inline
  // -------------------------------------------------------------------------

  describe('#75 canvas acquisition failures', () => {
    /** One series of 1,500 annual rows: over the response budget, so an auto call stages. */
    const OVER_BUDGET = Array.from({ length: 1_500 }, (_, index) => ({
      series_key: 'USA.NGDP_RPCH.A',
      time_period: String(1000 + index),
      value: index + 0.123456,
      status: null,
    }));

    /** Well-formed and never issued: the shape of an id past its TTL or lost on a restart. */
    const STALE_ID = 'ZZZZZZZZZZ';

    const NOT_FOUND_RECOVERY =
      'Omit canvas_id to stage the result on a fresh canvas. The tables staged on the expired canvas went with it, so stage again each one you still need.';
    const CAPACITY_RECOVERY =
      'Pass a canvas_id you already hold to stage the result on it, or use output_mode="auto" to receive the complete result inline.';

    /** The framework's own hints, which this tool's recovery replaces. */
    const FRAMEWORK_NOT_FOUND_HINT = 'Re-run the tool that produced this canvas_id';
    const FRAMEWORK_CAPACITY_HINT = 'retry once idle canvases pass their TTL';

    type Trigger = 'auto over budget' | 'output_mode canvas';

    /** The input that reaches canvas acquisition by `trigger`, and serves its data. */
    const reach = (trigger: Trigger): Record<string, unknown> => {
      if (trigger === 'output_mode canvas') return { output_mode: 'canvas' };
      mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: OVER_BUDGET });
      return {};
    };

    let canvas: DataCanvas | undefined;
    let heldId = '';

    /**
     * A DuckDB canvas whose tenant may hold `cap` canvases, one of them minted
     * here and held: at cap 1 an omitted canvas_id is refused, at cap 2 it mints.
     */
    const realCanvas = async (cap: number) => {
      const provider = new DuckdbProvider({
        defaultRowLimit: 10_000,
        exportRootPath: '.canvas-exports',
        memoryLimitMb: 128,
        schemaSniffRows: 100,
      });
      const live = new DataCanvas(
        provider,
        new CanvasRegistry(provider, {
          absoluteCapMs: 60_000,
          maxCanvasesPerTenant: cap,
          sweeperIntervalMs: 0,
          ttlMs: 60_000,
        }),
      );
      canvas = live;
      heldId = (await live.acquire(undefined, createMockContext({ tenantId: 'test' }))).canvasId;
      (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue(live);
      return live;
    };

    afterEach(async () => {
      await canvas?.shutdown(createMockContext({ tenantId: 'test' }));
      canvas = undefined;
    });

    const call = (input: Record<string, unknown>) =>
      runToolContract(
        imfQueryDataset,
        { dataflow_id: 'WEO', key: 'USA.NGDP_RPCH.A', ...input },
        { context: { tenantId: 'test' } },
      );

    it.each([
      ['auto over budget', 'held', 1],
      ['auto over budget', 'omitted', 2],
      ['output_mode canvas', 'held', 1],
      ['output_mode canvas', 'omitted', 2],
    ] as const)(
      '%s with canvas_id %s stages when the canvas is acquired',
      async (trigger, id, cap) => {
        const live = await realCanvas(cap);

        const response = await call({
          ...reach(trigger),
          ...(id === 'held' ? { canvas_id: heldId } : {}),
        });
        const structured = response.structuredContent as {
          canvas_id: string;
          staged: boolean;
          table_name: string;
        };

        expect(response.isError).toBeFalsy();
        expect(structured.staged).toBe(true);
        if (id === 'held') expect(structured.canvas_id).toBe(heldId);
        else expect(structured.canvas_id).not.toBe(heldId);
        const instance = await live.acquire(
          structured.canvas_id,
          createMockContext({ tenantId: 'test' }),
        );
        expect((await instance.describe()).map((table) => table.name)).toEqual([
          structured.table_name,
          `${structured.table_name}_codes`,
        ]);
      },
    );

    it.each(['auto over budget', 'output_mode canvas'] as const)(
      '%s with an expired canvas_id fails as canvas_not_found with this tool’s recovery',
      async (trigger) => {
        await realCanvas(1);

        const response = await call({ ...reach(trigger), canvas_id: STALE_ID });
        const error = contractError(response);
        const text = textOf(response);

        expect(error).toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          message: `Canvas '${STALE_ID}' is not found or has expired, so the result could not be staged on it.`,
          data: {
            reason: 'canvas_not_found',
            canvasId: STALE_ID,
            recovery: { hint: NOT_FOUND_RECOVERY },
          },
        });
        expect(text).toContain(`Recovery: ${NOT_FOUND_RECOVERY}`);
        expect(text).toContain('(reason canvas_not_found');
        expect(JSON.stringify(response)).not.toContain(FRAMEWORK_NOT_FOUND_HINT);
      },
    );

    it('output_mode canvas with no canvas_id at the canvas cap fails as a retryable canvas_capacity_exhausted', async () => {
      await realCanvas(1);

      const response = await call({ output_mode: 'canvas' });
      const error = contractError(response);
      const text = textOf(response);

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        message:
          'DataCanvas is at its canvas cap, so output_mode="canvas" could not stage the result on a fresh canvas.',
        data: {
          reason: 'canvas_capacity_exhausted',
          retryable: true,
          recovery: { hint: CAPACITY_RECOVERY },
        },
      });
      expect(text).toContain(`Recovery: ${CAPACITY_RECOVERY}`);
      expect(text).toContain('(reason canvas_capacity_exhausted · retryable');
      expect(JSON.stringify(response)).not.toContain(FRAMEWORK_CAPACITY_HINT);
    });

    it.each([
      ['every row', OVER_BUDGET],
      [
        'every row including the very wide first row',
        [
          {
            series_key: 'USA.NGDP_RPCH.A',
            time_period: '2020',
            value: null,
            status: 'X'.repeat(60_000),
          },
          ...MOCK_OBSERVATIONS.slice(1),
        ],
      ],
    ])(
      'auto over budget with no canvas_id at the canvas cap returns %s inline on both surfaces',
      async (_label, observations) => {
        mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations });
        await realCanvas(1);

        const response = await call({});
        const structured = response.structuredContent as InlineResult;
        const text = textOf(response);
        expect(response.isError).toBeFalsy();
        expect(structured).toMatchObject({
          staged: false,
          truncated: false,
          observation_count: observations.length,
          observations,
        });
        expect(structured).not.toHaveProperty('canvas_id');
        expect(structured).not.toHaveProperty('table_name');
        expect(structured).not.toHaveProperty('retrieval_guidance');
        expect(text).toContain(observations[0]?.status ?? '**Truncated:** false');
      },
    );

    it('records the auto-mode fallback at warning, since nothing else shows the cap was hit', async () => {
      mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: OVER_BUDGET });
      await realCanvas(1);
      const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });

      const result = await imfQueryDataset.handler(
        imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'USA.NGDP_RPCH.A' }),
        ctx,
      );
      const warnings = (ctx.log as MockContextLogger).calls.filter(
        (entry) => entry.level === 'warning',
      );

      expect(result).toMatchObject({ staged: false, truncated: false });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.msg).toBe(
        'DataCanvas is at its canvas cap; the complete result was returned inline',
      );
      expect(warnings[0]?.data).toMatchObject({
        dataflowId: 'WEO',
        key: 'USA.NGDP_RPCH.A',
        cap: 1,
        activeCount: 1,
      });
    });

    it('returns the entire series inventory inline when automatic staging reaches capacity', async () => {
      const series = Array.from(
        { length: 1_200 },
        (_, index) => `C${String(index).padStart(4, '0')}.${'LONG_INDICATOR_'.repeat(8)}.A`,
      );
      mockSvc.fetchData.mockResolvedValue({
        ...MOCK_QUERY_RESULT,
        observations: series.map((series_key, index) => ({
          series_key,
          time_period: '2023',
          value: index,
          status: null,
        })),
        seriesAttributesByKey: Object.fromEntries(series.map((key) => [key, NGDPD_ATTRS])),
      });
      await realCanvas(1);

      const response = await call({ key: '*.NGDPD.A' });
      const structured = response.structuredContent as InlineResult;
      expect(structured).toMatchObject({
        staged: false,
        truncated: false,
        observation_count: 1_200,
      });
      expect(structured.series_metadata?.map((entry) => entry.series_key)).toEqual(series);
      expect([...cellsByKey(textOf(response)).keys()]).toEqual(series);
    });

    /** A failure acquisition can raise that this tool must not translate or absorb. */
    const untouched = (
      kind: 'another McpError' | 'a cancellation' | 'an error that is not an McpError',
      id: 'supplied' | 'omitted',
    ): Error => {
      // A provider failure opening the canvas, which carries no reason to read.
      if (kind === 'an error that is not an McpError') {
        return new Error('Failed to open the DuckDB canvas database.');
      }
      if (kind === 'a cancellation') {
        return id === 'supplied'
          ? new McpError(JsonRpcErrorCode.NotFound, 'Canvas not found or expired.', {
              reason: 'canvas_not_found',
              canvasId: EXISTING_CANVAS_ID,
            })
          : new McpError(
              JsonRpcErrorCode.RateLimited,
              'Tenant has reached the active canvas cap (1).',
              {
                reason: 'canvas_capacity_exhausted',
                retryable: true,
              },
            );
      }
      // The same codes without the reasons, so neither is read off the code alone.
      return id === 'supplied'
        ? new McpError(JsonRpcErrorCode.NotFound, 'Canvas registry is shutting down.')
        : new McpError(JsonRpcErrorCode.RateLimited, 'Too many requests.');
    };

    it.each([
      ['auto over budget', 'supplied', 'another McpError'],
      ['auto over budget', 'omitted', 'another McpError'],
      ['auto over budget', 'supplied', 'a cancellation'],
      ['auto over budget', 'omitted', 'a cancellation'],
      ['output_mode canvas', 'supplied', 'another McpError'],
      ['output_mode canvas', 'omitted', 'another McpError'],
      ['output_mode canvas', 'supplied', 'a cancellation'],
      ['output_mode canvas', 'omitted', 'a cancellation'],
      ['auto over budget', 'supplied', 'an error that is not an McpError'],
      ['auto over budget', 'omitted', 'an error that is not an McpError'],
      ['output_mode canvas', 'supplied', 'an error that is not an McpError'],
      ['output_mode canvas', 'omitted', 'an error that is not an McpError'],
    ] as const)('%s with canvas_id %s rethrows %s untouched', async (trigger, id, kind) => {
      const caller = new AbortController();
      const error = untouched(kind, id);
      const acquire = vi.fn(() => {
        // The caller cancels while the canvas is being acquired.
        if (kind === 'a cancellation') caller.abort();
        return Promise.reject(error);
      });
      (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({ acquire });
      const ctx = createMockContext({
        tenantId: 'test',
        errors: imfQueryDataset.errors,
        signal: caller.signal,
      });
      const input = imfQueryDataset.input.parse({
        dataflow_id: 'WEO',
        key: 'USA.NGDP_RPCH.A',
        ...reach(trigger),
        ...(id === 'supplied' ? { canvas_id: EXISTING_CANVAS_ID } : {}),
      });

      await expect(imfQueryDataset.handler(input, ctx)).rejects.toBe(error);
      expect(acquire).toHaveBeenCalledWith(id === 'supplied' ? EXISTING_CANVAS_ID : undefined, ctx);
    });

    /** The refusals acquisition raises, carrying the fields only the server's log keeps. */
    const refusal = {
      notFound: () =>
        new McpError(JsonRpcErrorCode.NotFound, 'Canvas not found or expired.', {
          reason: 'canvas_not_found',
          canvasId: EXISTING_CANVAS_ID,
        }),
      atCap: () =>
        new McpError(
          JsonRpcErrorCode.RateLimited,
          'Tenant has reached the active canvas cap (1).',
          { reason: 'canvas_capacity_exhausted', retryable: true, activeCount: 1, cap: 1 },
        ),
    };

    it.each([
      ['canvas_not_found', 'an expired canvas_id', { canvas_id: EXISTING_CANVAS_ID }, 'notFound'],
      ['canvas_capacity_exhausted', 'output_mode canvas at the cap', {}, 'atCap'],
    ] as const)(
      'keeps the acquisition refusal as the cause of %s (%s)',
      async (reason, _label, id, kind) => {
        const refused = refusal[kind]();
        (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
          acquire: vi.fn(() => Promise.reject(refused)),
        });
        const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
        const input = imfQueryDataset.input.parse({
          dataflow_id: 'WEO',
          key: 'USA.NGDP_RPCH.A',
          output_mode: 'canvas',
          ...id,
        });

        const error = await captureMcpError(() => imfQueryDataset.handler(input, ctx));

        expect(error.data?.reason).toBe(reason);
        expect(error.cause).toBe(refused);
      },
    );

    it.each(['supplied', 'omitted'] as const)(
      'auto under budget with canvas_id %s returns inline at the canvas cap without acquiring',
      async (id) => {
        const live = await realCanvas(1);
        const acquire = vi.spyOn(live, 'acquire');

        const response = await call(id === 'supplied' ? { canvas_id: STALE_ID } : {});

        expect(response.isError).toBeFalsy();
        expect(response.structuredContent).toMatchObject({
          staged: false,
          truncated: false,
          observation_count: 3,
        });
        expect(response.structuredContent).not.toHaveProperty('canvas_id');
        expect(acquire).not.toHaveBeenCalled();
      },
    );

    it('declares both canvas acquisition reasons with this tool’s recovery', () => {
      const entry = (reason: string) => imfQueryDataset.errors?.find((e) => e.reason === reason);

      expect(entry('canvas_not_found')).toEqual({
        reason: 'canvas_not_found',
        code: JsonRpcErrorCode.NotFound,
        when: 'canvas_id names a canvas that has expired, was replaced while idle, was lost on a server restart, or belongs to another session, and the result was to be staged on it (it spilled, or output_mode="canvas")',
        severity: 'warning',
        recovery: NOT_FOUND_RECOVERY,
      });
      expect(entry('canvas_capacity_exhausted')).toEqual({
        reason: 'canvas_capacity_exhausted',
        code: JsonRpcErrorCode.RateLimited,
        when: 'output_mode="canvas" was requested without canvas_id while DataCanvas holds as many canvases as it allows; an auto-mode call there returns the result inline instead',
        retryable: true,
        severity: 'warning',
        recovery: CAPACITY_RECOVERY,
      });
      expect(entry('response_too_large')).toBeUndefined();
    });

    it('says before the call how an expired canvas_id and the canvas cap behave', () => {
      const schema = z.toJSONSchema(imfQueryDataset.output) as {
        properties: Record<string, JsonSchemaNode>;
      };
      const canvasId = imfQueryDataset.input.shape.canvas_id.description ?? '';

      expect(imfQueryDataset.description).toContain(
        'Inline results are complete, including when auto mode reaches the canvas cap.',
      );
      expect(canvasId).toContain(
        'A canvas_id that has expired fails as canvas_not_found once the result is staged: omit it to stage onto a fresh canvas.',
      );
      expect(canvasId).toContain(
        'At the canvas cap only a canvas_id you hold can stage; omitted there, auto mode returns the result inline and output_mode="canvas" fails as canvas_capacity_exhausted.',
      );
      expect(canvasId).toContain('replaces a canvas idle for 10 minutes');
      expect(schema.properties.truncated?.description).toContain(
        'Inline results always return the full selection.',
      );
      expect(schema.properties.retrieval_guidance?.description).toContain('Present when staged.');
    });
  });

  // -------------------------------------------------------------------------
  // #64: reference periods on series and observations
  // -------------------------------------------------------------------------

  describe('#64 reference periods', () => {
    it('carries a series and an observation reference period through both channels', async () => {
      serveCpiStructure();
      serveSeries(
        [
          {
            series_key: 'USA.CPI._T.IX.M',
            unit: null,
            scale: '0',
            decimals: null,
            reference_period: '2010A',
          },
        ],
        () => ({ time_period: '2026-M08', reference_period: '2010A' }),
      );

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'CPI',
        key: 'USA.CPI._T.IX.M',
        last_n_observations: 1,
      });
      const structured = response.structuredContent as {
        series_attributes: { reference_period?: string };
        observations: Array<{ reference_period?: string }>;
      };
      const text = textOf(response);

      expect(structured.series_attributes.reference_period).toBe('2010A');
      expect(structured.observations[0]?.reference_period).toBe('2010A');
      expect(seriesLineCells(text)).toContain('reference period 2010A');
      expect(text.split('\n')).toContain(
        '| Series Key | Time Period | Value (base units) | Status | Reference Period |',
      );
      expect(text.split('\n')).toContain('| USA.CPI._T.IX.M | 2026-M08 | 0.5 | — | 2010A |');
    });

    it('adds no observation column when only the series carries one', async () => {
      serveCpiStructure();
      serveSeries([
        {
          series_key: 'USA.PPI._T.IX.M',
          unit: 'IX',
          scale: '0',
          decimals: 2,
          reference_period: '2010=100',
        },
      ]);

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'PPI',
        key: 'USA.PPI._T.IX.M',
        last_n_observations: 1,
      });
      const structured = response.structuredContent as {
        series_attributes: { reference_period?: string };
        observations: object[];
      };
      const text = textOf(response);

      expect(structured.series_attributes.reference_period).toBe('2010=100');
      expect(structured.observations[0]).not.toHaveProperty('reference_period');
      expect(seriesLineCells(text)).toContain('reference period 2010=100');
      expect(text).not.toContain('Reference Period');
    });

    it('adds nothing on any surface when no series or observation carries one', async () => {
      serveSeries([
        { series_key: 'USA.NGDP_RPCH.A', unit: 'PT', scale: '0', decimals: 3 },
        { series_key: 'GBR.NGDP_RPCH.A', unit: 'PT', scale: '0', decimals: 3 },
      ]);
      const registerTable = vi.fn().mockResolvedValue({ tableName: 'x', rowCount: 2, columns: [] });
      (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-64', registerTable }),
      });

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'WEO',
        key: 'USA+GBR.NGDP_RPCH.A',
        output_mode: 'canvas',
      });
      const structured = response.structuredContent as {
        series_attributes: object;
        series_metadata: object[];
        observations: object[];
      };
      const text = textOf(response);

      expect(structured.series_attributes).not.toHaveProperty('reference_period');
      for (const entry of [...structured.series_metadata, ...structured.observations]) {
        expect(entry).not.toHaveProperty('reference_period');
      }
      expect(text).not.toMatch(/reference period/i);
      const [, rows] = registerTable.mock.calls[0] as [string, Array<Record<string, unknown>>];
      for (const row of rows) {
        expect(row).toMatchObject({ series_reference_period: null, reference_period: null });
      }
    });

    it('gives each series its own value, rendering — for one that has none', async () => {
      serveCpiStructure();
      const entries: AttributeEntry[] = [
        {
          series_key: 'USA.CPI._T.IX.M',
          unit: null,
          scale: '0',
          decimals: null,
          reference_period: '2010A',
        },
        {
          series_key: 'KNA.CPI._T.IX.M',
          unit: null,
          scale: '0',
          decimals: null,
          reference_period: 'Multiple',
        },
        {
          series_key: 'GBR.CPI._T.IX.M',
          unit: null,
          scale: '0',
          decimals: null,
          reference_period: '2015A',
        },
        { series_key: 'FRA.CPI._T.IX.M', unit: null, scale: '0', decimals: null },
      ];
      serveSeries(entries);

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'CPI',
        key: '*.CPI._T.IX.M',
        last_n_observations: 1,
      });
      const structured = response.structuredContent as { series_metadata: AttributeEntry[] };
      const text = textOf(response);

      expect(structured.series_metadata).toEqual(entries);
      expect(structured.series_metadata[3]).not.toHaveProperty('reference_period');
      expect(attributeTable(text)?.columns).toEqual([
        'Unit',
        'Scale',
        'Decimals',
        'Reference Period',
        'Series',
      ]);
      const byKey = cellsByKey(text);
      expect(byKey.get('USA.CPI._T.IX.M')?.[3]).toBe('2010A');
      expect(byKey.get('KNA.CPI._T.IX.M')?.[3]).toBe('Multiple');
      expect(byKey.get('GBR.CPI._T.IX.M')?.[3]).toBe('2015A');
      expect(byKey.get('FRA.CPI._T.IX.M')?.[3]).toBe('—');
    });

    it('stages series_reference_period and reference_period on every row', async () => {
      serveCpiStructure();
      mockSvc.fetchData.mockResolvedValue({
        ...MOCK_QUERY_RESULT,
        observations: [
          {
            series_key: 'KNA.CPI._T.IX.M',
            time_period: '2024-M09',
            value: 112.3,
            status: null,
            reference_period: '2010M1',
          },
          {
            series_key: 'KNA.CPI._T.IX.M',
            time_period: '2024-M10',
            value: 112.9,
            status: null,
            reference_period: '2010A',
          },
        ],
        seriesAttributes: { unit: null, scale: '0', decimals: null, reference_period: 'Multiple' },
        seriesAttributesByKey: {
          'KNA.CPI._T.IX.M': {
            unit: null,
            scale: '0',
            decimals: null,
            reference_period: 'Multiple',
          },
        },
      });
      const registerTable = vi.fn().mockResolvedValue({ tableName: 'x', rowCount: 2, columns: [] });
      (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
        acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-64', registerTable }),
      });

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'CPI',
        key: 'KNA.CPI._T.IX.M',
        start_period: '2024-09',
        end_period: '2024-10',
        output_mode: 'canvas',
      });
      const [, rows] = registerTable.mock.calls[0] as [string, Array<Record<string, unknown>>];

      expect(
        (response.structuredContent as { series_attributes: AttributeEntry }).series_attributes
          .reference_period,
      ).toBe('Multiple');
      expect(
        rows.map(({ time_period, series_reference_period, reference_period }) => [
          time_period,
          series_reference_period,
          reference_period,
        ]),
      ).toEqual([
        ['2024-M09', 'Multiple', '2010M1'],
        ['2024-M10', 'Multiple', '2010A'],
      ]);
    });

    it('escapes a | or backtick in a reference period on every rendered surface', () => {
      const awkward = 'APRIL|2016 `x`';
      const escaped = 'APRIL\\|2016 \\`x\\`';
      const single = (
        formatResult({
          code_labels: [],
          dataflow_id: 'CPI',
          key: 'USA.CPI._T.IX.M',
          observations: [
            {
              series_key: 'USA.CPI._T.IX.M',
              time_period: '2024-M01',
              value: 1,
              status: null,
              reference_period: awkward,
            },
          ],
          series_attributes: { unit: null, scale: null, decimals: null, reference_period: awkward },
          observation_count: 1,
          staged: false,
          truncated: false,
          source: 'Source: International Monetary Fund, CPI, https://data.imf.org/',
        })[0] as { text: string }
      ).text;
      const multi = (
        formatResult({
          code_labels: [],
          dataflow_id: 'CPI',
          key: 'USA+GBR.CPI._T.IX.M',
          observations: [],
          series_attributes: { unit: null, scale: null, decimals: null, reference_period: awkward },
          series_metadata: [
            {
              series_key: 'USA.CPI._T.IX.M',
              unit: null,
              scale: null,
              decimals: null,
              reference_period: awkward,
            },
            { series_key: 'GBR.CPI._T.IX.M', unit: null, scale: null, decimals: null },
          ],
          observation_count: 0,
          staged: false,
          truncated: false,
          source: 'Source: International Monetary Fund, CPI, https://data.imf.org/',
        })[0] as { text: string }
      ).text;

      expect(single).toContain(`**Series:** reference period ${escaped}`);
      const observationRow = single.split('\n').find((line) => line.startsWith('| USA.CPI'));
      expect(rowCells(observationRow ?? '')).toHaveLength(5);
      expect(rowCells(observationRow ?? '')[4]).toBe(escaped);
      expect(cellsByKey(multi).get('USA.CPI._T.IX.M')).toEqual(['—', '—', '—', awkward]);
      expect(multi).toContain(escaped);
    });

    it('describes each new field as present only when published', () => {
      const schema = z.toJSONSchema(imfQueryDataset.output) as {
        properties: Record<string, JsonSchemaNode & { required?: string[] }>;
      };
      const descriptions = [
        schema.properties.series_attributes?.properties?.reference_period?.description,
        schema.properties.series_metadata?.items?.properties?.reference_period?.description,
        schema.properties.observations?.items?.properties?.reference_period?.description,
      ];

      for (const description of descriptions) {
        expect(description).toMatch(/present only/i);
      }
      expect(schema.properties.series_attributes?.required).not.toContain('reference_period');
    });
  });

  describe('#69/#70 declared data-path failures', () => {
    const contractRecovery = (reason: string) =>
      imfQueryDataset.errors?.find((entry) => entry.reason === reason)?.recovery ?? '';
    const contentText = (response: Awaited<ReturnType<typeof runToolContract>>) =>
      (response.content as Array<{ text?: string }>).map((block) => block.text ?? '').join('\n');

    /** The errors ImfSdmxService.fetchData settles a transient failure to — no hint of their own. */
    const SERVICE_FAILURES = [
      {
        reason: 'data_unavailable',
        error: new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'IMF data request did not finish within the 45-second budget for one call.',
          { reason: 'data_unavailable', retryable: true, retryAttempts: 2 },
        ),
        code: JsonRpcErrorCode.ServiceUnavailable,
        extra: { retryAttempts: 2 },
      },
      {
        reason: 'rate_limited',
        error: new McpError(
          JsonRpcErrorCode.RateLimited,
          'IMF data request failed with HTTP 429.',
          {
            reason: 'rate_limited',
            retryable: true,
            status: 429,
            retryAfter: 2,
            retryAttempts: 4,
          },
        ),
        code: JsonRpcErrorCode.RateLimited,
        extra: { retryAfter: 2, status: 429 },
      },
    ];

    it.each(SERVICE_FAILURES)(
      'carries $reason with its code, retryable, and declared recovery on both channels',
      async ({ reason, error, code, extra }) => {
        mockSvc.fetchData.mockRejectedValue(error);

        const response = await runToolContract(imfQueryDataset, {
          dataflow_id: 'WEO',
          key: 'USA.NGDP_RPCH.A',
        });
        const wire = contractError(response);
        const text = unescapeMarkdown(contentText(response));

        expect(wire.code).toBe(code);
        expect(wire.message).toBe(error.message);
        expect(wire.data).toMatchObject({ reason, retryable: true, ...extra });
        expect(contractRecovery(reason)).not.toBe('');
        expect(wire.data?.recovery).toEqual({ hint: contractRecovery(reason) });
        expect(text).toContain(error.message);
        expect(text).toContain(contractRecovery(reason));
        expect(text).toContain(reason);
        expect(text).toContain('retryable');
      },
    );

    it('declares data_unavailable and rate_limited as retryable service-thrown reasons', () => {
      const entry = (reason: string) => imfQueryDataset.errors?.find((e) => e.reason === reason);

      expect(entry('data_unavailable')).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        retryable: true,
        thrownBy: 'service',
      });
      expect(entry('data_unavailable')?.recovery).toMatch(/retry/i);
      expect(entry('data_unavailable')?.recovery).toMatch(/narrow/i);
      expect(entry('rate_limited')).toMatchObject({
        code: JsonRpcErrorCode.RateLimited,
        retryable: true,
        thrownBy: 'service',
      });
      expect(entry('rate_limited')?.recovery).toContain('retryAfter');
    });

    it('runs the latest-N re-fetch in the same call, so a spent budget fails it as data_unavailable', async () => {
      mockSvc.fetchData
        .mockResolvedValueOnce({
          ...MOCK_QUERY_RESULT,
          observations: [
            { series_key: 'USA.NGDP_RPCH.A', time_period: '2031', value: null, status: null },
          ],
        })
        .mockRejectedValueOnce(SERVICE_FAILURES[0]?.error);

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'WEO',
        key: 'USA.NGDP_RPCH.A',
        last_n_observations: 1,
      });

      expect(contractError(response)).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'data_unavailable', retryable: true },
      });
      const [first, second] = mockSvc.fetchData.mock.calls;
      expect(first?.[8]).toBe(1);
      expect(second?.[8]).toBeUndefined();
      // The Context is what the service keys the call's budget on.
      expect(second?.[6]).toBe(first?.[6]);
    });
  });

  // -------------------------------------------------------------------------
  // #72: the availability end is the last day with data
  // -------------------------------------------------------------------------

  describe('#72 the availability end is the last day with data', () => {
    /**
     * The service's reading of WEO's live `USA` constraint, whose annotations are
     * the half-open `[1980-01-01, 2032-01-01)` around 1980–2031.
     */
    const WEO_RANGE = constraintTimeRange('1980-01-01', '2032-01-01');
    const WEO_YEARS = Array.from({ length: 52 }, (_, index) => ({
      series_key: 'USA.NGDP_RPCH.A',
      time_period: `${1980 + index}`,
      value: index + 0.5,
      status: null,
    }));

    it('reaches the last period with start_period set to the reported end', async () => {
      mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: WEO_YEARS });

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'WEO',
        key: 'USA.NGDP_RPCH.A',
        start_period: WEO_RANGE.time_period_end ?? 'absent',
      });

      expect(response.isError).toBeFalsy();
      expect(
        (
          response.structuredContent as { observations: Array<{ time_period: string }> }
        ).observations.map((obs) => obs.time_period),
      ).toEqual(['2031']);
    });

    it('states the inclusive range in the no_data message and data, once per surface', async () => {
      mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: [] });
      mockSvc.fetchAvailabilityConstraint.mockResolvedValue({
        series_count: 8200,
        available_codes: { FREQUENCY: { count: 1, codes: ['A'] } },
        ...WEO_RANGE,
      });
      const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
      const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'USA.ZZZ.A' });

      const err = await captureMcpError(() => imfQueryDataset.handler(input, ctx));

      const range = 'Available time range: 1980-01-01 – 2031-12-31.';
      expect(err.data?.reason).toBe('no_data');
      expect(err.message).toContain(range);
      expect(recoveryHint(err)).not.toContain('1980-01-01');
      expect(recoveryHint(err)).not.toContain('2031-12-31');
      expect(recoveryHint(err)).toContain('USA.*.*');
      expect(err.data?.availability).toMatchObject({
        time_period_start: '1980-01-01',
        time_period_end: '2031-12-31',
      });
    });

    it('carries the inclusive range on data.dataflow_availability for an uncovered code', async () => {
      mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, observations: [] });
      availabilityByScope(
        availability(0),
        availability(
          8200,
          { FREQUENCY: { count: 1, codes: ['A'] } },
          {
            start: WEO_RANGE.time_period_start,
            end: WEO_RANGE.time_period_end,
          },
        ),
      );
      const ctx = createMockContext({ tenantId: 'test', errors: imfQueryDataset.errors });
      const input = imfQueryDataset.input.parse({ dataflow_id: 'WEO', key: 'TUR.NGDP_RPCH.A' });

      const err = await captureMcpError(() => imfQueryDataset.handler(input, ctx));

      expect(err.data?.dataflow_availability).toMatchObject({ time_period_end: '2031-12-31' });
    });
  });

  // -------------------------------------------------------------------------
  // #74: mixed-frequency ordering across the full selection
  // -------------------------------------------------------------------------

  describe('#74 mixed-frequency selection remains chronologically ordered', () => {
    const KEY = 'USA+GBR+DEU+FRA+JPN.CPI.*';
    const YEARS = Array.from({ length: 16 }, (_, index) => 1990 + index);
    const LABELS_OF: Record<string, (year: number) => string[]> = {
      A: (year) => [`${year}`],
      Q: (year) => [1, 2, 3, 4].map((quarter) => `${year}-Q${quarter}`),
      M: (year) =>
        Array.from({ length: 12 }, (_, month) => `${year}-M${String(month + 1).padStart(2, '0')}`),
    };
    /**
     * Five economies at A, Q, and M over 1990–2005, in the order the service
     * returns them: far past the inline budget, so each call is cut part-way
     * through a year whose quarters are not all behind the cut.
     */
    const ROWS = sortByPeriod(
      ['USA', 'GBR', 'DEU', 'FRA', 'JPN'].flatMap((economy) =>
        Object.entries(LABELS_OF).flatMap(([frequency, labelsOf]) =>
          YEARS.flatMap((year) =>
            labelsOf(year).map((time_period, index) => ({
              series_key: `${economy}.CPI.${frequency}`,
              time_period,
              value: year + index / 100,
              status: null,
            })),
          ),
        ),
      ),
    );

    it('returns every row in order through one call without a canvas', async () => {
      mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, key: KEY, observations: ROWS });
      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'CPI',
        key: KEY,
        start_period: '1990',
      });
      const structured = response.structuredContent as InlineResult;
      expect(structured.observations).toEqual(ROWS);
      expect(structured.truncated).toBe(false);
      expect(structured).not.toHaveProperty('retrieval_guidance');
    });

    it('lists series_metadata by first appearance in that order, with series_attributes its first entry', async () => {
      // A unit per frequency, so the series heading the list is visible in series_attributes.
      const seriesAttributesByKey = Object.fromEntries(
        [...new Set(ROWS.map((obs) => obs.series_key))].map((seriesKey) => [
          seriesKey,
          { unit: `unit ${seriesKey.slice(-1)}`, scale: '0', decimals: 2 },
        ]),
      );
      mockSvc.fetchData.mockResolvedValue({
        ...MOCK_QUERY_RESULT,
        key: KEY,
        observations: ROWS,
        seriesAttributesByKey,
      });

      const response = await runToolContract(imfQueryDataset, { dataflow_id: 'CPI', key: KEY });
      const structured = response.structuredContent as {
        series_attributes: Record<string, unknown>;
        series_metadata: Array<{ series_key: string } & Record<string, unknown>>;
      };

      // 1990-M01 opens the result, then 1990-Q1, then 1990.
      expect(structured.series_metadata.map((entry) => entry.series_key)).toEqual(
        ['M', 'Q', 'A'].flatMap((frequency) =>
          ['USA', 'GBR', 'DEU', 'FRA', 'JPN'].map((economy) => `${economy}.CPI.${frequency}`),
        ),
      );
      expect(structured.series_attributes).toEqual({ unit: 'unit M', scale: '0', decimals: 2 });
      expect(structured.series_metadata[0]).toEqual({
        series_key: 'USA.CPI.M',
        ...structured.series_attributes,
      });
    });

    it('keeps last_n_observations to each series’ last N periods, in the same order', async () => {
      mockSvc.fetchData.mockResolvedValue({ ...MOCK_QUERY_RESULT, key: KEY, observations: ROWS });

      const response = await runToolContract(imfQueryDataset, {
        dataflow_id: 'CPI',
        key: KEY,
        last_n_observations: 2,
      });

      /** Each frequency's last two periods, in the order the dates they span run. */
      const lastTwo = [
        ['A', '2004'],
        ['A', '2005'],
        ['Q', '2005-Q3'],
        ['Q', '2005-Q4'],
        ['M', '2005-M11'],
        ['M', '2005-M12'],
      ];
      expect(
        (
          response.structuredContent as {
            observations: Array<{ series_key: string; time_period: string }>;
          }
        ).observations.map((obs) => `${obs.series_key} ${obs.time_period}`),
      ).toEqual(
        lastTwo.flatMap(([frequency, period]) =>
          ['USA', 'GBR', 'DEU', 'FRA', 'JPN'].map(
            (economy) => `${economy}.CPI.${frequency} ${period}`,
          ),
        ),
      );
    });
  });
});

/** The tool over the service it ships with, against a stubbed portal (`stubUpstream`). */
describe('imfQueryDataset over the IMF service', () => {
  beforeEach(async () => {
    const { ImfSdmxService } = await vi.importActual<
      typeof import('@/services/imf-sdmx/imf-sdmx-service.js')
    >('@/services/imf-sdmx/imf-sdmx-service.js');
    vi.mocked(getImfSdmxService).mockReturnValue(
      new ImfSdmxService(
        {} as ConstructorParameters<typeof ImfSdmxService>[0],
        {} as ConstructorParameters<typeof ImfSdmxService>[1],
        'https://portal.example/external/sdmx/3.0',
        30_000,
      ),
    );
    vi.mocked(getCanvas).mockReturnValue(undefined);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** One COFER call, with the retry backoff run out on the fake clock. */
  const call = async (
    answers: Parameters<typeof stubUpstream>[0] = {},
    input: Partial<z.input<typeof imfQueryDataset.input>> = {},
  ) => {
    const received = stubUpstream({
      catalog: answerJson(COFER_CATALOG),
      structure: answerJson(COFER_STRUCTURE),
      data: answerCofer(),
      ...answers,
    });
    const pending = runToolContract(imfQueryDataset, {
      dataflow_id: 'COFER',
      key: COFER_KEY,
      ...input,
    });
    await vi.runAllTimersAsync();
    const response = await pending;
    const text = (response.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('\n');
    return {
      response,
      text,
      received,
      structured: response.structuredContent as Record<string, unknown>,
    };
  };

  describe('#87 HTTP 200 answers without SDMX data', () => {
    const BUSY = { errors: [{ code: 500, message: 'busy on mirror-node-7' }] };
    /** The portal's answer for a key with no data: a dataset without its series. */
    const answerEmpty: UpstreamAnswer = async (url, nth, init) => {
      const body = (await (await answerCofer()(url, nth, init)).json()) as {
        data: { dataSets: Array<{ series?: unknown }> };
      };
      delete body.data.dataSets[0]!.series;
      return Response.json(body);
    };

    it('fails the catalog as dataflow_list_unavailable, not the id as not found', async () => {
      const { response, received } = await call({ catalog: answerJson(BUSY) });

      expect(contractError(response).data?.reason).toBe('dataflow_list_unavailable');
      expect(received.catalog).toHaveLength(4);
    });

    it('fails the data request as retryable data_unavailable on both surfaces', async () => {
      const { response, text, received } = await call({ data: answerJson(BUSY) });

      const { code, data } = contractError(response);
      expect(code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(data).toMatchObject({
        reason: 'data_unavailable',
        retryable: true,
        recovery: { hint: expect.stringMatching(/retry/i) },
      });
      expect(text).toContain('reason data_unavailable');
      expect(JSON.stringify(response)).not.toContain('mirror-node-7');
      expect(received.data).toHaveLength(4);
      expect(received.availability).toHaveLength(0);
    });

    it('answers from the good body after a bad one', async () => {
      const { structured, received } = await call({
        data: (url, nth, init) => (nth === 1 ? Response.json(BUSY) : answerCofer()(url, nth, init)),
      });

      expect(structured.observation_count).toBe(2);
      expect(received.data).toHaveLength(2);
    });

    it('claims no coverage when the availability answer has no series count, and says what to do', async () => {
      const { response, text, received } = await call({
        data: answerEmpty,
        availability: () => new Response('<error>busy on mirror-node-7</error>'),
      });

      const { message, data = {} } = contractError(response);
      expect(message).toBe(`No data returned for key '${COFER_KEY}' in dataflow 'COFER'`);
      expect(data.reason).toBe('no_data');
      expect(data).not.toHaveProperty('availability');
      const { hint } = data.recovery as { hint: string };
      expect(hint).toContain('could not be checked');
      expect(hint).toContain('Retry');
      expect(hint).toContain('imf_get_database');
      expect(hint).toContain('available_only=true');
      expect(unescapeMarkdown(text)).toContain(hint);
      // The static recovery reads an availability context this error does not carry.
      expect(hint).not.toContain('availability context');
      expect(JSON.stringify(response)).not.toContain('mirror-node-7');
      expect(received.availability).toHaveLength(1);
    });

    it('still names an empty dataflow when both constraints count 0 series', async () => {
      const { response, received } = await call({
        data: answerEmpty,
        availability: () =>
          new Response(
            '<com:Annotation id="series_count"><com:AnnotationTitle>0</com:AnnotationTitle></com:Annotation>',
          ),
      });

      expect(contractError(response).message).toContain(
        "Dataflow 'COFER' publishes no series at all",
      );
      expect(received.availability).toHaveLength(2);
    });
  });

  describe('#90 release dates and the dataset note', () => {
    const DATES = {
      publication_date: '2026-09-30T13:00:00Z',
      update_date: '2026-09-30T13:00:00.123456789Z',
    };
    const REFUSED = /release metadata, so it could not be read/g;
    /** Refuses a request that names attributes, as a structure the portal has since changed does. */
    const refuseLists: UpstreamAnswer = (url, nth, init) =>
      (url.searchParams.has('attributes') ? answerUnknownAttribute : answerCofer())(url, nth, init);

    /** The JSON block the text channel carries the note in. */
    const noteInText = (text: string) =>
      (JSON.parse(fencedCodeBlock(text).lines.join('\n')) as Record<string, unknown>)
        .dataset_methodology_notes;

    it('returns both dates on both surfaces, from the one data request', async () => {
      const { response, structured, text, received } = await call();

      expect(response.isError).toBeFalsy();
      expect(structured).toMatchObject(DATES);
      expect(structured).not.toHaveProperty('dataset_methodology_notes');
      expect(structured).not.toHaveProperty('notice');
      expect(text).toContain(
        '**Publication date:** 2026-09-30T13:00:00Z | **Update date:** 2026-09-30T13:00:00.123456789Z',
      );
      expect(received.data).toHaveLength(1);
      expect(received.probe).toHaveLength(0);
    });

    it('gains no WEO-only field outside WEO', async () => {
      const { structured, text } = await call({}, { include_methodology_notes: true });

      expect(structured.series_attributes).toEqual({ unit: 'PT', scale: '0', decimals: null });
      expect(text).not.toMatch(/WEO|base_year|latest_actual_annual_data|country_update_date/);
    });

    it('returns the whole dataset note on both surfaces when notes are requested', async () => {
      const { structured, text } = await call({}, { include_methodology_notes: true });

      expect(structured.dataset_methodology_notes).toBe(COFER_NOTE);
      expect(noteInText(text)).toBe(COFER_NOTE);
    });

    it('returns a null note for a dataset that carries none', async () => {
      const { structured, text } = await call(
        { data: answerCofer({ ...COFER_RELEASE, METHODOLOGY_NOTES: null }) },
        { include_methodology_notes: true },
      );

      expect(structured).toMatchObject({ ...DATES, dataset_methodology_notes: null });
      expect(noteInText(text)).toBeNull();
    });

    it('returns null dates and no notice for a structure that attaches none', async () => {
      const { structured, text, received } = await call({
        structure: answerJson(coferStructure({ attributes: ['OBS_STATUS'] })),
      });

      expect(structured).toMatchObject({ publication_date: null, update_date: null });
      expect(structured).not.toHaveProperty('notice');
      expect(text).toContain('**Publication date:** — | **Update date:** —');
      expect(received.data[0]).not.toContain('attributes');
    });

    it('keeps the observations of a refused list and says the dates are unknown, beside another notice', async () => {
      const { response, structured, text, received } = await call(
        { data: refuseLists },
        { key: 'G001.AFXRA+AFXRA.CI_USD.SHRO_PT.Q', include_methodology_notes: true },
      );

      expect(response.isError).toBeFalsy();
      expect(received.data).toHaveLength(2);
      expect(structured).toMatchObject({
        publication_date: null,
        update_date: null,
        dataset_methodology_notes: null,
        observation_count: 2,
      });
      const notice = String(structured.notice);
      expect(notice.match(REFUSED)).toHaveLength(1);
      expect(notice).toContain('publication_date, update_date and dataset_methodology_notes');
      // The + member dropped as a repeat is still reported, in the same slot.
      expect(notice).toContain(`Queried as ${COFER_KEY}.`);
      expect(unescapeMarkdown(text).match(REFUSED)).toHaveLength(1);
    });

    describe('when last_n_observations is fetched twice', () => {
      /** The last cell is null padding, so N=1 hides the value before it. */
      const padded =
        (answer: UpstreamAnswer): UpstreamAnswer =>
        async (url, nth, init) => {
          const response = await answer(url, nth, init);
          if (response.status !== 200) return response;
          const body = (await response.json()) as {
            data: {
              dataSets: Array<{
                series: Record<string, { observations: Record<string, unknown> }>;
              }>;
            };
          };
          const series = body.data.dataSets[0]!.series['0:0:0:0:0']!;
          series.observations = {
            ...(url.searchParams.has('lastNObservations') ? {} : { '0': ['56.8', null] }),
            '1': [null, null],
          };
          return Response.json(body);
        };

      it('reads the dates with the full answer', async () => {
        const { structured, received } = await call(
          { data: padded(answerCofer()) },
          { last_n_observations: 1 },
        );

        expect(
          received.data.map((url) => new URL(url).searchParams.get('lastNObservations')),
        ).toEqual(['1', null]);
        expect(received.data.every((url) => url.includes('PUBLICATION_DATE'))).toBe(true);
        expect(structured).toMatchObject({
          ...DATES,
          observations: [{ time_period: '2025-Q1', value: 56.8 }],
        });
      });

      it('asks once for a list the portal refuses, and says so once', async () => {
        const { structured, received } = await call(
          { data: padded(refuseLists) },
          { last_n_observations: 1 },
        );

        expect(received.data.map((url) => new URL(url).searchParams.has('attributes'))).toEqual([
          true,
          false,
          false,
        ]);
        expect(String(structured.notice).match(REFUSED)).toHaveLength(1);
        expect(structured.observations).toMatchObject([{ time_period: '2025-Q1', value: 56.8 }]);
      });
    });
  });
});
