/**
 * @fileoverview Tests for the imf_get_database tool.
 * @module tests/tools/imf-get-database.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { captureMcpError, contractError } from '../helpers/errors.js';

vi.mock('@/services/imf-sdmx/imf-sdmx-service.js', () => ({
  getImfSdmxService: vi.fn(),
}));

import { imfGetDatabase } from '@/mcp-server/tools/definitions/imf-get-database.tool.js';
import { getImfSdmxService } from '@/services/imf-sdmx/imf-sdmx-service.js';
import { constraintTimeRange } from '@/services/imf-sdmx/time-period.js';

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
    {
      id: 'COUNTRY',
      name: 'Country',
      position: 0,
      codelist: [
        { id: 'USA', name: 'United States' },
        { id: 'GBR', name: 'United Kingdom' },
      ],
    },
    {
      id: 'INDICATOR',
      name: 'Indicator',
      position: 1,
      codelist: [{ id: 'NGDP_RPCH', name: 'GDP, Constant prices, Percent change' }],
    },
    {
      id: 'FREQUENCY',
      name: 'Frequency',
      position: 2,
      codelist: [{ id: 'A', name: 'Annual' }],
    },
  ],
};

const MOCK_AVAILABILITY = {
  series_count: 8200,
  available_codes: {
    COUNTRY: ['USA', 'GBR'],
    INDICATOR: ['NGDP_RPCH', 'UNKNOWN_INDICATOR'],
    FREQUENCY: ['A'],
  },
  // The service's reading of WEO's live annotations, the half-open [1980-01-01, 2032-01-01).
  ...constraintTimeRange('1980-01-01', '2032-01-01'),
};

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

describe('imfGetDatabase', () => {
  let mockSvc: {
    findDataflow: ReturnType<typeof vi.fn>;
    fetchDataflowAvailability: ReturnType<typeof vi.fn>;
    fetchDataflowStructure: ReturnType<typeof vi.fn>;
    describeDataflowMiss: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockSvc = {
      describeDataflowMiss: vi
        .fn()
        .mockImplementation((dataflowId: string) =>
          Promise.resolve({ message: `Dataflow '${dataflowId}' not found` }),
        ),
      findDataflow: vi.fn().mockResolvedValue(MOCK_DATAFLOW),
      fetchDataflowAvailability: vi.fn().mockResolvedValue(MOCK_AVAILABILITY),
      fetchDataflowStructure: vi.fn().mockResolvedValue(MOCK_STRUCTURE),
    };
    (getImfSdmxService as ReturnType<typeof vi.fn>).mockReturnValue(mockSvc);
  });

  describe('#105 scoped availability', () => {
    const run = (key: string, extra: Record<string, unknown> = {}) =>
      runToolContract(imfGetDatabase, { dataflow_id: 'WEO', key, ...extra });

    it('normalizes members and retains the scope while filtering and paging', async () => {
      const extra = {
        available_only: false,
        dimension_id: 'COUNTRY',
        limit: 1,
        codelist_filter: 'United',
      };
      const response = await run(' usa ++USA +gbr . * . a ', extra);
      expect(mockSvc.fetchDataflowAvailability.mock.calls[0]?.[3]).toBe('USA+GBR.*.A');
      expect(response.structuredContent).toMatchObject({
        key: 'USA+GBR.*.A',
        available_only: true,
        series_count: 8200,
        time_period_end: '2031-12-31',
        notice: expect.stringContaining('1 empty + member, 1 duplicate + member'),
        dimensions: [
          { available_count: 2, matched_count: 2, next_offset: 1, codelist: [{ id: 'USA' }] },
        ],
      });
      const text = JSON.stringify(response.content);
      expect(text).toContain('`USA+GBR.*.A`');
      expect(text).toContain('offset=1');
      expect(text).toContain('duplicate + member');
      expect(text).toContain('combination');
      const last = await run('usa.*.a+GBR.*.A', { ...extra, offset: 1 });
      expect(last.structuredContent).toMatchObject({
        key: 'USA+GBR.*.A',
        notice: expect.stringContaining('joined whole keys'),
        dimensions: [{ codelist: [{ id: 'GBR' }] }],
      });
      const past = await run('USA+GBR.*.A', { ...extra, offset: 2 });
      expect(past.structuredContent).toMatchObject({
        notice: expect.stringContaining('past the end'),
        dimensions: [{ codelist: [] }],
      });
    });

    it('rejects a hierarchy with a scope but ignores blank keys', async () => {
      expect(
        imfGetDatabase.input.safeParse({
          dataflow_id: 'WEO',
          dimension_id: 'COUNTRY',
          key: '*.*.*',
          hierarchy_id: 'tree',
        }).success,
      ).toBe(false);
      expect((await run('  ')).structuredContent).not.toHaveProperty('key');
      expect(mockSvc.fetchDataflowAvailability).not.toHaveBeenCalled();
    });

    it.each([
      ['USA.A', 'key_dimension_mismatch'],
      ['USA..A', 'empty_key_segment'],
      ['USA+*.*.A', 'wildcard_in_code_list'],
      ['US.*.A', 'invalid_key_code'],
    ])('rejects %s before the availability lookup', async (key, reason) => {
      const response = await run(key);
      expect(contractError(response).data).toMatchObject({
        reason,
        recovery: { hint: expect.any(String) },
      });
      expect(JSON.stringify(response.content)).toContain(reason);
      expect(mockSvc.fetchDataflowAvailability).not.toHaveBeenCalled();
    });

    it('distinguishes an empty selection from unusable coverage and URL refusal', async () => {
      mockSvc.fetchDataflowAvailability
        .mockResolvedValueOnce({
          series_count: 0,
          available_codes: {},
          time_period_start: null,
          time_period_end: null,
        })
        .mockRejectedValueOnce(new Error('unusable'))
        .mockRejectedValueOnce(
          new McpError(JsonRpcErrorCode.InvalidParams, 'private URL', { reason: 'key_too_long' }),
        );
      const empty = await run('USA+USA.*.A');
      expect(empty.structuredContent).toMatchObject({
        key: 'USA.*.A',
        series_count: 0,
        time_period_start: null,
        time_period_end: null,
        notice: expect.stringMatching(/duplicate.*no series/i),
        dimensions: Array(3).fill({ codelist: [], available_count: 0 }),
      });
      expect(JSON.stringify(empty.content)).toMatch(/no series/i);
      expect(contractError(await run('USA.*.A')).data?.reason).toBe('availability_unavailable');
      const refused = await run('USA+GBR.*.A');
      expect(contractError(refused).data).toMatchObject({
        reason: 'key_too_long',
        position: 1,
        memberCount: 2,
      });
      expect(JSON.stringify(refused)).not.toContain('private URL');
    });
  });

  it('#47 characterizes normal default previews in both result channels', async () => {
    const response = await runToolContract(imfGetDatabase, { dataflow_id: 'WEO' });

    expect(response.structuredContent).toEqual({
      dataflow_id: 'WEO',
      agency_id: 'IMF.RES',
      version: '9.0.0',
      name: 'World Economic Outlook',
      key_format: 'COUNTRY.INDICATOR.FREQUENCY',
      truncated: false,
      dimensions: [
        {
          id: 'COUNTRY',
          name: 'Country',
          position: 0,
          codelist: [
            { id: 'USA', name: 'United States' },
            { id: 'GBR', name: 'United Kingdom' },
          ],
          codelist_truncated: false,
          unfiltered_count: 2,
          matched_count: 2,
          returned_count: 2,
          offset: 0,
        },
        {
          id: 'INDICATOR',
          name: 'Indicator',
          position: 1,
          codelist: [{ id: 'NGDP_RPCH', name: 'GDP, Constant prices, Percent change' }],
          codelist_truncated: false,
          unfiltered_count: 1,
          matched_count: 1,
          returned_count: 1,
          offset: 0,
        },
        {
          id: 'FREQUENCY',
          name: 'Frequency',
          position: 2,
          codelist: [{ id: 'A', name: 'Annual' }],
          codelist_truncated: false,
          unfiltered_count: 1,
          matched_count: 1,
          returned_count: 1,
          offset: 0,
        },
      ],
      source: 'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    });
    expect(response.content).toEqual(imfGetDatabase.format!(response.structuredContent as never));
  });

  it('#47 characterizes normal selected-dimension paging in both result channels', async () => {
    const response = await runToolContract(imfGetDatabase, {
      dataflow_id: 'WEO',
      dimension_id: 'COUNTRY',
      limit: 1,
      offset: 1,
    });

    expect(response.structuredContent).toEqual({
      dataflow_id: 'WEO',
      agency_id: 'IMF.RES',
      version: '9.0.0',
      name: 'World Economic Outlook',
      dimension_id: 'COUNTRY',
      hierarchies: null,
      key_format: 'COUNTRY.INDICATOR.FREQUENCY',
      truncated: true,
      dimensions: [
        {
          id: 'COUNTRY',
          name: 'Country',
          position: 0,
          codelist: [{ id: 'GBR', name: 'United Kingdom' }],
          codelist_truncated: true,
          unfiltered_count: 2,
          matched_count: 2,
          returned_count: 1,
          offset: 1,
        },
      ],
      source: 'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    });
    expect(response.content).toEqual(imfGetDatabase.format!(response.structuredContent as never));
  });

  it('#47 keeps explicit available_only=false byte-identical to the omitted normal mode', async () => {
    const omitted = await runToolContract(imfGetDatabase, { dataflow_id: 'WEO' });
    const explicitFalse = await runToolContract(imfGetDatabase, {
      dataflow_id: 'WEO',
      available_only: false,
    });

    expect(explicitFalse.structuredContent).toEqual(omitted.structuredContent);
    expect(explicitFalse.content).toEqual(omitted.content);
    expect(mockSvc.fetchDataflowAvailability).not.toHaveBeenCalled();
  });

  it('#47 exposes default availability previews for every structure dimension in both channels', async () => {
    const response = await runToolContract(imfGetDatabase, {
      dataflow_id: 'WEO',
      available_only: true,
    });
    const structured = response.structuredContent as {
      available_only: boolean;
      series_count: number;
      time_period_start: string | null;
      time_period_end: string | null;
      dimensions: Array<{
        id: string;
        available_count: number;
        returned_count: number;
        codelist: Array<{ id: string; name: string }>;
      }>;
    };
    const text = (response.content as Array<{ text?: string }>)
      .map((block) => block.text ?? '')
      .join('\n');

    expect(structured).toMatchObject({
      available_only: true,
      series_count: 8200,
      time_period_start: '1980-01-01',
      time_period_end: '2031-12-31',
    });
    // #72: content[] states the same inclusive range structuredContent carries.
    expect(text).toContain('**Available time range:** 1980-01-01 – 2031-12-31');
    expect(structured.dimensions.map((dimension) => dimension.id)).toEqual([
      'COUNTRY',
      'INDICATOR',
      'FREQUENCY',
    ]);
    expect(structured.dimensions.find((dimension) => dimension.id === 'INDICATOR')).toMatchObject({
      available_count: 2,
      returned_count: 2,
      codelist: expect.arrayContaining([
        { id: 'NGDP_RPCH', name: 'GDP, Constant prices, Percent change' },
        { id: 'UNKNOWN_INDICATOR', name: 'UNKNOWN_INDICATOR' },
      ]),
    });
    expect(text).toContain('**Availability coverage:** true');
    expect(text).toContain('8,200 series');
    expect(text).toContain('1980-01-01');
    expect(text).toContain('UNKNOWN_INDICATOR');
    expect(text).toContain('2 available');
  });

  it('#55 requests coverage by the resolved agency, id, and version in both channels', async () => {
    // GPT is published by IMF.SPR; its availability request 404s by bare id.
    const gpt = {
      agencyId: 'IMF.SPR',
      id: 'GPT',
      version: '1.0.1',
      name: 'IMF Global Policy Tracker',
    };
    mockSvc.findDataflow.mockResolvedValue(gpt);
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dataflowId: 'GPT',
      agencyId: 'IMF.SPR',
      version: '1.0.1',
      name: gpt.name,
    });

    const response = await runToolContract(imfGetDatabase, {
      dataflow_id: 'GPT',
      available_only: true,
    });
    const text = (response.content as Array<{ text?: string }>)
      .map((block) => block.text ?? '')
      .join('\n');

    expect(mockSvc.fetchDataflowAvailability).toHaveBeenCalledOnce();
    expect(mockSvc.fetchDataflowAvailability.mock.calls[0]?.[0]).toMatchObject({
      agencyId: 'IMF.SPR',
      id: 'GPT',
      version: '1.0.1',
    });
    expect(response.structuredContent).toMatchObject({
      dataflow_id: 'GPT',
      agency_id: 'IMF.SPR',
      available_only: true,
      series_count: 8200,
    });
    expect(text).toContain('**Agency:** IMF.SPR');
    expect(text).toContain('8,200 series');
  });

  it('#47 includes constraint-absent dimensions as empty coverage', async () => {
    mockSvc.fetchDataflowAvailability.mockResolvedValue({
      ...MOCK_AVAILABILITY,
      available_codes: { COUNTRY: ['USA'] },
    });

    const result = await imfGetDatabase.handler(
      imfGetDatabase.input.parse({ dataflow_id: 'WEO', available_only: true }),
      createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors }),
    );

    expect(result.dimensions.find((dimension) => dimension.id === 'INDICATOR')).toMatchObject({
      available_count: 0,
      returned_count: 0,
      codelist: [],
      codelist_truncated: false,
    });
  });

  it('#47 renders selected availability page counts, truncation, and continuation', async () => {
    const response = await runToolContract(imfGetDatabase, {
      dataflow_id: 'WEO',
      available_only: true,
      dimension_id: 'COUNTRY',
      limit: 1,
      offset: 0,
    });
    const structured = response.structuredContent as {
      dimension_id: string;
      truncated: boolean;
      dimensions: Array<{
        available_count: number;
        returned_count: number;
        offset: number;
        codelist_truncated: boolean;
        next_offset?: number;
      }>;
    };
    const text = (response.content as Array<{ text?: string }>)
      .map((block) => block.text ?? '')
      .join('\n');

    expect(structured).toMatchObject({
      dimension_id: 'COUNTRY',
      truncated: true,
      dimensions: [
        {
          available_count: 2,
          returned_count: 1,
          offset: 0,
          codelist_truncated: true,
          next_offset: 1,
        },
      ],
    });
    expect(text).toContain('**Selected dimension:** `COUNTRY`');
    expect(text).toContain('**Truncated:** true');
    expect(text).toContain('2 available before filtering');
    expect(text).toContain('offset=1');
  });

  it('#47 composes availability filtering, label joining, and selected-dimension paging', async () => {
    const codes = Array.from({ length: 55 }, (_, index) => ({
      id: `CODE_${index}`,
      name: index % 2 === 0 ? `Keep ${index}` : `Drop ${index}`,
    }));
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dimensions: [{ id: 'INDICATOR', name: 'Indicator', position: 0, codelist: codes }],
    });
    mockSvc.fetchDataflowAvailability.mockResolvedValue({
      ...MOCK_AVAILABILITY,
      available_codes: { INDICATOR: codes.map((code) => code.id) },
    });
    const input = (offset: number) =>
      imfGetDatabase.input.parse({
        dataflow_id: 'WEO',
        available_only: true,
        dimension_id: 'INDICATOR',
        codelist_filter: 'keep',
        limit: 10,
        offset,
      });

    const first = await imfGetDatabase.handler(
      input(0),
      createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors }),
    );
    const middle = await imfGetDatabase.handler(
      input(10),
      createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors }),
    );
    const final = await imfGetDatabase.handler(
      input(20),
      createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors }),
    );
    const pastEndCtx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const pastEnd = await imfGetDatabase.handler(input(30), pastEndCtx);

    expect(first.dimensions[0]).toMatchObject({
      available_count: 55,
      matched_count: 28,
      returned_count: 10,
      offset: 0,
      codelist_truncated: true,
      next_offset: 10,
    });
    expect([
      ...first.dimensions[0]!.codelist,
      ...middle.dimensions[0]!.codelist,
      ...final.dimensions[0]!.codelist,
    ]).toEqual(codes.filter((code) => code.name.startsWith('Keep')));
    expect(final.dimensions[0]).toMatchObject({
      returned_count: 8,
      offset: 20,
      codelist_truncated: true,
    });
    expect(final.dimensions[0]).not.toHaveProperty('next_offset');
    expect(pastEnd.dimensions[0]).toMatchObject({ returned_count: 0, offset: 30 });
    expect(getEnrichment(pastEndCtx).notice).toContain('past the end');
  });

  it('#47 reports an availability filter miss in both result channels', async () => {
    const response = await runToolContract(imfGetDatabase, {
      dataflow_id: 'WEO',
      available_only: true,
      dimension_id: 'COUNTRY',
      codelist_filter: 'no such published code',
    });
    const structured = response.structuredContent as {
      codelist_filter: string;
      dimensions: Array<{ available_count: number; matched_count: number; returned_count: number }>;
    };
    const text = (response.content as Array<{ text?: string }>)
      .map((block) => block.text ?? '')
      .join('\n');

    expect(structured.codelist_filter).toBe('no such published code');
    expect(structured.dimensions[0]).toMatchObject({
      available_count: 2,
      matched_count: 0,
      returned_count: 0,
    });
    expect(text).toContain('no matches for codelist_filter');
    expect(text).toContain('No codes matched codelist_filter');
  });

  it('#47 preserves dimension_not_found in availability mode before fetching coverage', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });

    await expect(
      imfGetDatabase.handler(
        imfGetDatabase.input.parse({
          dataflow_id: 'WEO',
          available_only: true,
          dimension_id: 'UNKNOWN',
        }),
        ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'dimension_not_found' },
    });
    expect(mockSvc.fetchDataflowAvailability).not.toHaveBeenCalled();
  });

  it('#47 declares and returns retryable availability_unavailable without a codelist fallback', async () => {
    mockSvc.fetchDataflowAvailability.mockRejectedValue(new Error('malformed coverage'));
    const response = await runToolContract(imfGetDatabase, {
      dataflow_id: 'WEO',
      available_only: true,
    });
    const error = (
      response.structuredContent as { error: { code: number; data: Record<string, unknown> } }
    ).error;
    const text = (response.content as Array<{ text?: string }>)
      .map((block) => block.text ?? '')
      .join('\n');

    expect(
      imfGetDatabase.errors?.find((entry) => entry.reason === 'availability_unavailable'),
    ).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      retryable: true,
    });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'availability_unavailable' },
    });
    expect(text).toContain('Retry');
    expect(text).not.toContain('United States');
  });

  it('returns structure with dimensions and key_format', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO' });
    const result = await imfGetDatabase.handler(input, ctx);

    expect(result.dataflow_id).toBe('WEO');
    expect(result.agency_id).toBe('IMF.RES');
    expect(result.key_format).toBe('COUNTRY.INDICATOR.FREQUENCY');
    expect(result.dimensions).toHaveLength(3);
    expect(result.dimensions[0]!.id).toBe('COUNTRY');
    expect(result.dimensions[0]!.codelist[0]).toEqual({ id: 'USA', name: 'United States' });
    expect(result.source).toBe(
      'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    );
  });

  it('#37 declares external-world access at the tool-definition boundary', () => {
    expect(imfGetDatabase.annotations).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
    });
  });

  it('#12 surfaces dsd_version and structure_ref when the structure carries them', async () => {
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dataflowId: 'IIP',
      name: 'International Investment Position (IIP)',
      version: '13.0.0',
      dsdId: 'DSD_BOP',
      dsdVersion: '24.0.0',
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'IIP' });
    const result = await imfGetDatabase.handler(input, ctx);

    // Flow identity preserved; DSD identity exposed additively.
    expect(result.version).toBe('13.0.0');
    expect(result.name).toBe('International Investment Position (IIP)');
    expect((result as { dsd_version?: string }).dsd_version).toBe('24.0.0');
    expect((result as { structure_ref?: string }).structure_ref).toBe('DSD_BOP');
  });

  it('#12 format renders the DSD structure line when dsd_version/structure_ref are present', () => {
    const output = {
      dataflow_id: 'IIP',
      agency_id: 'IMF.STA',
      version: '13.0.0',
      dsd_version: '24.0.0',
      structure_ref: 'DSD_BOP',
      name: 'International Investment Position (IIP)',
      key_format: 'COUNTRY.INDICATOR.FREQUENCY',
      truncated: false,
      dimensions: [
        {
          id: 'COUNTRY',
          name: 'Country',
          position: 0,
          codelist: [{ id: 'USA', name: 'United States' }],
          codelist_truncated: false,
          unfiltered_count: 1,
          matched_count: 1,
          returned_count: 1,
          offset: 0,
        },
      ],
      source:
        'Source: International Monetary Fund, International Investment Position (IIP), https://data.imf.org/',
    };
    const blocks = imfGetDatabase.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('DSD_BOP');
    expect(text).toContain('24.0.0');
  });

  it('throws ctx.fail("dataflow_not_found") when dataflow does not exist', async () => {
    mockSvc.findDataflow.mockResolvedValue(undefined);
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'NONEXISTENT' });

    await expect(imfGetDatabase.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'dataflow_not_found' },
    });
  });

  it('throws ctx.fail("structure_unavailable") when DSD fetch fails', async () => {
    mockSvc.fetchDataflowStructure.mockRejectedValue(new Error('API timeout'));
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO' });

    await expect(imfGetDatabase.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'structure_unavailable' },
    });
  });

  it('declares structure_unavailable retryable, as its recovery says, and fails with it', async () => {
    const entry = imfGetDatabase.errors?.find((e) => e.reason === 'structure_unavailable');
    expect(entry).toMatchObject({ retryable: true });
    expect(entry?.recovery).toMatch(/retry/i);

    mockSvc.fetchDataflowStructure.mockRejectedValue(new Error('API timeout'));
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO' });

    await expect(imfGetDatabase.handler(input, ctx)).rejects.toMatchObject({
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

    it('keeps a cancelled structure read as RequestCancelled, never structure_unavailable', async () => {
      const caller = new AbortController();
      mockSvc.fetchDataflowStructure.mockImplementation(cancelledRead(caller));
      const ctx = createMockContext({
        tenantId: 'test',
        errors: imfGetDatabase.errors,
        signal: caller.signal,
      });

      const err = await captureMcpError(() =>
        imfGetDatabase.handler(imfGetDatabase.input.parse({ dataflow_id: 'WEO' }), ctx),
      );

      expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(err.data?.reason).toBeUndefined();
    });

    it('keeps a cancelled availability read as RequestCancelled, never availability_unavailable', async () => {
      const caller = new AbortController();
      mockSvc.fetchDataflowAvailability.mockImplementation(cancelledRead(caller));
      const ctx = createMockContext({
        tenantId: 'test',
        errors: imfGetDatabase.errors,
        signal: caller.signal,
      });

      const err = await captureMcpError(() =>
        imfGetDatabase.handler(
          imfGetDatabase.input.parse({ dataflow_id: 'WEO', available_only: true }),
          ctx,
        ),
      );

      expect(err.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(err.data?.reason).toBeUndefined();
    });
  });

  it('throws ctx.fail("dataflow_not_found") when DSD fetch returns not-found error', async () => {
    mockSvc.fetchDataflowStructure.mockRejectedValue(new Error('not found'));
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO' });

    await expect(imfGetDatabase.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'dataflow_not_found' },
    });
  });

  it('truncates codelists longer than 50 entries', async () => {
    const largeCodelist = Array.from({ length: 60 }, (_, i) => ({
      id: `C${i}`,
      name: `Country ${i}`,
    }));
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dimensions: [
        { id: 'COUNTRY', name: 'Country', position: 0, codelist: largeCodelist },
        ...MOCK_STRUCTURE.dimensions.slice(1),
      ],
    });

    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO' });
    const result = await imfGetDatabase.handler(input, ctx);

    const countryDim = result.dimensions[0]!;
    expect(countryDim.codelist).toHaveLength(50);
    expect(countryDim.codelist_truncated).toBe(true);
  });

  it('does not set codelist_truncated when codelist is within limit', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO' });
    const result = await imfGetDatabase.handler(input, ctx);

    expect(result.dimensions[0]!.codelist_truncated).toBe(false);
  });

  it('formats output with key_format prominently', () => {
    const output = {
      dataflow_id: 'WEO',
      agency_id: 'IMF.RES',
      version: '9.0.0',
      name: 'World Economic Outlook',
      key_format: 'COUNTRY.INDICATOR.FREQUENCY',
      truncated: false,
      dimensions: [
        {
          id: 'COUNTRY',
          name: 'Country',
          position: 0,
          codelist: [{ id: 'USA', name: 'United States' }],
          codelist_truncated: false,
          unfiltered_count: 1,
          matched_count: 1,
          returned_count: 1,
          offset: 0,
        },
      ],
      source: 'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    };
    const blocks = imfGetDatabase.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('COUNTRY.INDICATOR.FREQUENCY');
    expect(text).toContain('COUNTRY');
    expect(text).toContain('USA');
    expect(text).toContain('United States');
    expect(text).toContain('World Economic Outlook');
    expect(text).toContain('Source: International Monetary Fund');
    expect(text).toContain('https://data.imf.org/');
  });

  it('formats truncation notice when codelist_truncated is true', () => {
    const output = {
      dataflow_id: 'WEO',
      agency_id: 'IMF.RES',
      version: '9.0.0',
      name: 'World Economic Outlook',
      key_format: 'COUNTRY.INDICATOR.FREQUENCY',
      truncated: true,
      dimensions: [
        {
          id: 'COUNTRY',
          name: 'Country',
          position: 0,
          codelist: [{ id: 'USA', name: 'United States' }],
          codelist_truncated: true,
          unfiltered_count: 60,
          matched_count: 60,
          returned_count: 50,
          offset: 0,
          next_offset: 50,
        },
      ],
      source: 'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    };
    const blocks = imfGetDatabase.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('more matches remain');
  });

  // -------------------------------------------------------------------------
  // #8: codelist_filter
  // -------------------------------------------------------------------------

  it('codelist_filter filters by code ID substring (case-insensitive)', async () => {
    const largeCodelist = Array.from({ length: 60 }, (_, i) => ({
      id: `IND_${String(i).padStart(3, '0')}`,
      name: `Indicator ${i}`,
    }));
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dimensions: [
        {
          ...MOCK_STRUCTURE.dimensions[0],
          codelist: largeCodelist,
        },
        ...MOCK_STRUCTURE.dimensions.slice(1),
      ],
    });

    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO', codelist_filter: 'ind_001' });
    const result = await imfGetDatabase.handler(input, ctx);

    const countryDim = result.dimensions[0]!;
    expect(countryDim.codelist).toHaveLength(1);
    expect(countryDim.codelist[0]!.id).toBe('IND_001');
    // filter mode — not truncated
    expect(countryDim.codelist_truncated).toBe(false);
  });

  it('codelist_filter filters by name substring (case-insensitive)', async () => {
    const codelistWithDescriptions = [
      { id: 'PCPIPCH', name: 'Inflation, average consumer prices' },
      { id: 'NGDP_RPCH', name: 'GDP, Constant prices, Percent change' },
      { id: 'BCA', name: 'Current account balance' },
    ];
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dimensions: [
        { id: 'INDICATOR', name: 'Indicator', position: 0, codelist: codelistWithDescriptions },
        ...MOCK_STRUCTURE.dimensions.slice(1),
      ],
    });

    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO', codelist_filter: 'inflation' });
    const result = await imfGetDatabase.handler(input, ctx);

    const dim = result.dimensions[0]!;
    expect(dim.codelist).toHaveLength(1);
    expect(dim.codelist[0]!.id).toBe('PCPIPCH');
  });

  it('#40 bounds an unselected filtered preview at 50 entries', async () => {
    // 80 entries that all match "match"
    const largeCodelist = Array.from({ length: 80 }, (_, i) => ({
      id: `MATCH_${i}`,
      name: `Match entry ${i}`,
    }));
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dimensions: [
        { id: 'INDICATOR', name: 'Indicator', position: 0, codelist: largeCodelist },
        ...MOCK_STRUCTURE.dimensions.slice(1),
      ],
    });

    const response = await runToolContract(imfGetDatabase, {
      dataflow_id: 'WEO',
      codelist_filter: 'match',
    });
    const result = response.structuredContent as Awaited<ReturnType<typeof imfGetDatabase.handler>>;
    const text = (response.content as Array<{ type: string; text?: string }>)
      .map((block) => block.text ?? '')
      .join('\n');

    expect(result.truncated).toBe(true);
    expect(result.dimensions[0]).toMatchObject({
      codelist: expect.arrayContaining([{ id: 'MATCH_0', name: 'Match entry 0' }]),
      unfiltered_count: 80,
      matched_count: 80,
      returned_count: 50,
      offset: 0,
      codelist_truncated: true,
      next_offset: 50,
    });
    expect(result.dimensions[0]!.codelist).toHaveLength(50);
    expect(text).toContain('50 returned');
    expect(text).toContain('80 matched');
    expect(text).toContain('offset=50');
  });

  it('without codelist_filter: behavior unchanged (first 50, truncated flag)', async () => {
    const largeCodelist = Array.from({ length: 60 }, (_, i) => ({
      id: `C${i}`,
      name: `Country ${i}`,
    }));
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dimensions: [
        { id: 'COUNTRY', name: 'Country', position: 0, codelist: largeCodelist },
        ...MOCK_STRUCTURE.dimensions.slice(1),
      ],
    });

    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO' });
    const result = await imfGetDatabase.handler(input, ctx);

    expect(result.dimensions[0]).toMatchObject({
      unfiltered_count: 60,
      matched_count: 60,
      returned_count: 50,
      offset: 0,
      codelist_truncated: true,
      next_offset: 50,
    });
    expect(result.truncated).toBe(true);
    expect(result.dimensions[0]!.codelist).toHaveLength(50);
  });

  // -------------------------------------------------------------------------
  // #36: filter validation and normalization
  // -------------------------------------------------------------------------

  it('#36/#67 reads a whitespace-only codelist_filter as unset at the schema boundary', () => {
    expect(
      imfGetDatabase.input.parse({ dataflow_id: 'WEO', codelist_filter: '   ' }).codelist_filter,
    ).toBeUndefined();
  });

  it('#36 trims a padded filter once for matching, structured output, and content[]', async () => {
    const response = await runToolContract(imfGetDatabase, {
      dataflow_id: 'WEO',
      codelist_filter: '  Constant prices  ',
    });
    const structured = response.structuredContent as {
      codelist_filter?: string;
      dimensions: Array<{ codelist: Array<{ id: string }> }>;
    };
    const text = (response.content as Array<{ type: string; text?: string }>)
      .map((block) => block.text ?? '')
      .join('\n');

    expect(structured.codelist_filter).toBe('Constant prices');
    expect(structured.dimensions.flatMap((dimension) => dimension.codelist)).toContainEqual(
      expect.objectContaining({ id: 'NGDP_RPCH' }),
    );
    expect(text).toContain('`Constant prices`');
    expect(text).not.toContain('  Constant prices  ');
  });

  // -------------------------------------------------------------------------
  // #40: selected-dimension pagination and bounded response metadata
  // -------------------------------------------------------------------------

  it('#40 pages one selected dimension through the first, final, and past-end pages', async () => {
    const codelist = Array.from({ length: 55 }, (_, index) => ({
      id: `CODE_${index}`,
      name: `Code ${index}`,
    }));
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dimensions: [
        { id: 'INDICATOR', name: 'Indicator', position: 0, codelist },
        ...MOCK_STRUCTURE.dimensions.slice(1),
      ],
    });
    const ctx = () => createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });

    const first = await imfGetDatabase.handler(
      imfGetDatabase.input.parse({
        dataflow_id: 'WEO',
        dimension_id: 'INDICATOR',
        limit: 30,
        offset: 0,
      }),
      ctx(),
    );
    const final = await imfGetDatabase.handler(
      imfGetDatabase.input.parse({
        dataflow_id: 'WEO',
        dimension_id: 'INDICATOR',
        limit: 30,
        offset: 30,
      }),
      ctx(),
    );
    const pastEnd = await imfGetDatabase.handler(
      imfGetDatabase.input.parse({
        dataflow_id: 'WEO',
        dimension_id: 'INDICATOR',
        limit: 30,
        offset: 60,
      }),
      ctx(),
    );

    expect(first.dimensions).toHaveLength(1);
    expect(first.dimensions[0]).toMatchObject({
      id: 'INDICATOR',
      unfiltered_count: 55,
      matched_count: 55,
      returned_count: 30,
      offset: 0,
      codelist_truncated: true,
      next_offset: 30,
    });
    expect(final.dimensions[0]).toMatchObject({
      returned_count: 25,
      offset: 30,
      codelist_truncated: true,
    });
    expect(final.dimensions[0]).not.toHaveProperty('next_offset');
    expect(pastEnd.dimensions[0]).toMatchObject({
      matched_count: 55,
      returned_count: 0,
      offset: 60,
      codelist: [],
      codelist_truncated: true,
    });
    expect(pastEnd.dimensions[0]).not.toHaveProperty('next_offset');
    expect((imfGetDatabase.format!(pastEnd)[0] as { text: string }).text).toContain(
      'offset 60 is past the end',
    );
  });

  it('#40 applies codelist_filter before selected-dimension paging', async () => {
    const codelist = Array.from({ length: 70 }, (_, index) => ({
      id: index % 2 === 0 ? `MATCH_${index}` : `OTHER_${index}`,
      name: `Code ${index}`,
    }));
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dimensions: [{ id: 'INDICATOR', name: 'Indicator', position: 0, codelist }],
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const result = await imfGetDatabase.handler(
      imfGetDatabase.input.parse({
        dataflow_id: 'WEO',
        dimension_id: 'INDICATOR',
        codelist_filter: 'match_',
        limit: 10,
        offset: 10,
      }),
      ctx,
    );

    expect(result.dimensions[0]).toMatchObject({
      unfiltered_count: 70,
      matched_count: 35,
      returned_count: 10,
      offset: 10,
      codelist_truncated: true,
      next_offset: 20,
    });
    expect(result.dimensions[0]!.codelist.every((entry) => entry.id.startsWith('MATCH_'))).toBe(
      true,
    );
  });

  it('#40 rejects paging controls without dimension_id', () => {
    expect(() => imfGetDatabase.input.parse({ dataflow_id: 'WEO', limit: 10 })).toThrow();
    expect(() => imfGetDatabase.input.parse({ dataflow_id: 'WEO', offset: 10 })).toThrow();
  });

  it('#40 returns a declared structured error for an unknown dimension_id', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO', dimension_id: 'UNKNOWN' });

    await expect(imfGetDatabase.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'dimension_not_found',
        availableDimensions: ['COUNTRY', 'INDICATOR', 'FREQUENCY'],
      },
    });
  });

  it('#40 distinguishes a filtered zero-match page from an unresolved codelist', async () => {
    const filtered = await imfGetDatabase.handler(
      imfGetDatabase.input.parse({
        dataflow_id: 'WEO',
        dimension_id: 'INDICATOR',
        codelist_filter: 'zzzznomatch',
      }),
      createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors }),
    );
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dimensions: [{ id: 'EMPTY', name: 'Empty', position: 0, codelist: [] }],
    });
    const unresolved = await imfGetDatabase.handler(
      imfGetDatabase.input.parse({ dataflow_id: 'WEO', dimension_id: 'EMPTY' }),
      createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors }),
    );

    expect(filtered.dimensions[0]).toMatchObject({ unfiltered_count: 1, matched_count: 0 });
    expect(unresolved.dimensions[0]).toMatchObject({ unfiltered_count: 0, matched_count: 0 });
  });

  it('#40 carries page metadata and continuation through structuredContent and content[]', async () => {
    const codelist = Array.from({ length: 55 }, (_, index) => ({
      id: `CODE_${index}`,
      name: `Code ${index}`,
    }));
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dimensions: [{ id: 'INDICATOR', name: 'Indicator', position: 0, codelist }],
    });

    const response = await runToolContract(imfGetDatabase, {
      dataflow_id: 'WEO',
      dimension_id: 'INDICATOR',
      limit: 20,
      offset: 20,
    });
    const structured = response.structuredContent as {
      dimensions: Array<Record<string, unknown>>;
    };
    const text = (response.content as Array<{ type: string; text?: string }>)
      .map((block) => block.text ?? '')
      .join('\n');

    expect(structured.dimensions[0]).toMatchObject({
      matched_count: 55,
      returned_count: 20,
      offset: 20,
      next_offset: 40,
    });
    expect(structured).toMatchObject({ truncated: true });
    expect(text).toContain('20 returned');
    expect(text).toContain('55 matched');
    expect(text).toContain('offset 20');
    expect(text).toContain('offset=40');
    expect(text).toContain('**Truncated:** true');
  });

  // -------------------------------------------------------------------------
  // #27: a filter miss and an unresolved codelist are distinguishable
  // -------------------------------------------------------------------------

  /** Both causes render `codelist: []` with `codelist_truncated: false`. */
  const emptyEverywhere = () => ({
    ...MOCK_STRUCTURE,
    dimensions: MOCK_STRUCTURE.dimensions.map((d) => ({ ...d, codelist: [] })),
  });

  it('#27 emits a notice naming the filter and the unfiltered counts when nothing matches', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({
      dataflow_id: 'WEO',
      codelist_filter: 'zzzznomatch',
    });
    const result = await imfGetDatabase.handler(input, ctx);

    expect(result.dimensions.every((d) => d.codelist.length === 0)).toBe(true);

    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('zzzznomatch');
    // The unfiltered counts are what tell the caller the codes exist and the
    // filter is what missed — COUNTRY has 2, INDICATOR 1, FREQUENCY 1.
    expect(notice).toContain('COUNTRY (2)');
    expect(notice).toContain('INDICATOR (1)');
  });

  it('#27 emits a different notice, pointing at the resource, when a dimension has no resolvable codelist', async () => {
    mockSvc.fetchDataflowStructure.mockResolvedValue({
      ...MOCK_STRUCTURE,
      dimensions: [
        { id: 'COUNTERPART_COUNTRY', name: 'Counterpart Country', position: 0, codelist: [] },
        ...MOCK_STRUCTURE.dimensions.slice(1),
      ],
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO' });
    const result = await imfGetDatabase.handler(input, ctx);

    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('COUNTERPART_COUNTRY');
    expect(notice).toContain('structure did not provide codes');
    // The filter-miss wording must not appear — it would send the caller the wrong way.
    expect(notice).not.toContain('codelist_filter');
    // And no filter echo, which is the structured signal for this cause.
    expect((result as { codelist_filter?: string }).codelist_filter).toBeUndefined();
  });

  it('#27 emits no notice when every dimension resolves and no filter is set', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO' });
    await imfGetDatabase.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('#27 emits no notice when a filter matches somewhere, even though other dimensions come back empty', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    // "united" hits both COUNTRY codes and neither INDICATOR nor FREQUENCY. The
    // call succeeded, so the filter-miss notice must stay silent — firing it on
    // any empty dimension rather than all of them turns a good result into a
    // false alarm, and the per-dimension line already says which missed.
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO', codelist_filter: 'united' });
    const result = await imfGetDatabase.handler(input, ctx);

    expect(result.dimensions.map((d) => d.codelist.length)).toEqual([2, 0, 0]);
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('#27 separates the two causes in structuredContent AND content[] end to end', async () => {
    const filtered = await runToolContract(imfGetDatabase, {
      dataflow_id: 'WEO',
      codelist_filter: 'zzzznomatch',
    });
    mockSvc.fetchDataflowStructure.mockResolvedValue(emptyEverywhere());
    const unfiltered = await runToolContract(imfGetDatabase, { dataflow_id: 'WEO' });

    const sc = (r: typeof filtered) => r.structuredContent as Record<string, unknown>;
    const text = (r: typeof filtered) =>
      (r.content as Array<{ type: string; text?: string }>).map((b) => b.text ?? '').join('\n');

    // structuredContent: the notice and the filter echo both land on the wire.
    expect(sc(filtered).notice).toContain('zzzznomatch');
    expect(sc(filtered).codelist_filter).toBe('zzzznomatch');
    expect(sc(unfiltered).notice).toContain('No codelist resolved');
    expect(sc(unfiltered).codelist_filter).toBeUndefined();

    // content[]: the per-dimension line discriminates the cause and the
    // enrichment trailer carries the remediation — both reach content[].
    expect(text(filtered)).toContain('zzzznomatch');
    expect(text(unfiltered)).toContain('structure did not provide codes');
    expect(text(filtered)).not.toContain('no codelist resolved');
    expect(text(unfiltered)).not.toContain('zzzznomatch');
  });

  it('#27 echoes codelist_filter so the two empty causes differ in structuredContent', async () => {
    mockSvc.fetchDataflowStructure.mockResolvedValue(emptyEverywhere());
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const filtered = await imfGetDatabase.handler(
      imfGetDatabase.input.parse({ dataflow_id: 'WEO', codelist_filter: 'zzzznomatch' }),
      ctx,
    );
    const unfiltered = await imfGetDatabase.handler(
      imfGetDatabase.input.parse({ dataflow_id: 'WEO' }),
      createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors }),
    );

    // Identical dimension payloads — the echo is the only structured difference.
    expect(filtered.dimensions).toEqual(unfiltered.dimensions);
    expect((filtered as { codelist_filter?: string }).codelist_filter).toBe('zzzznomatch');
    expect((unfiltered as { codelist_filter?: string }).codelist_filter).toBeUndefined();
  });

  it('#27 renders the two empty causes as different lines in content[]', () => {
    const base = {
      dataflow_id: 'BOP',
      agency_id: 'IMF.STA',
      version: '1.0.0',
      name: 'Balance of Payments',
      key_format: 'COUNTRY',
      truncated: false,
      dimensions: [
        {
          id: 'COUNTRY',
          name: 'Country',
          position: 0,
          codelist: [],
          codelist_truncated: false,
          unfiltered_count: 1,
          matched_count: 0,
          returned_count: 0,
          offset: 0,
        },
      ],
      source: 'Source: International Monetary Fund, Balance of Payments, https://data.imf.org/',
    };

    const filtered = (
      imfGetDatabase.format!({ ...base, codelist_filter: 'zzzznomatch' })[0] as { text: string }
    ).text;
    const unfiltered = (
      imfGetDatabase.format!({
        ...base,
        dimensions: [{ ...base.dimensions[0]!, unfiltered_count: 0 }],
      })[0] as { text: string }
    ).text;

    expect(filtered).not.toBe(unfiltered);
    // Each line names its own cause; neither repeats the remediation, which the
    // filter header and the enrichment notice already carry once.
    expect(filtered).toContain('no matches for codelist_filter `zzzznomatch`');
    expect(unfiltered).toContain('no codelist resolved');
    expect(filtered).not.toContain('no codelist resolved');
    expect(unfiltered).not.toContain('zzzznomatch');
    // The old single line said neither thing.
    expect(filtered).not.toContain('no codelist entries available');
    expect(unfiltered).not.toContain('no codelist entries available');
  });

  // -------------------------------------------------------------------------
  // #19/#40: the description matches the bounded response
  // -------------------------------------------------------------------------

  it('#19/#40 description states the cap and names the selected-dimension paging path', () => {
    const d = imfGetDatabase.description;
    expect(d).not.toContain('dimension list and complete codelist');
    expect(d).toContain('codelist preview');
    expect(d).toContain(`capped at the first ${50} entries`);
    expect(d).toContain('codelist_filter');
    expect(d).toContain('dimension_id');
    expect(d).toContain('limit/offset');
    expect(d).toContain('imf://database/{dataflow_id}');
    expect(d).not.toContain('complete codelists');
  });

  it('truncation notice in format output names the escape hatch', () => {
    const output = {
      dataflow_id: 'WEO',
      agency_id: 'IMF.RES',
      version: '9.0.0',
      name: 'World Economic Outlook',
      key_format: 'COUNTRY.INDICATOR.FREQUENCY',
      truncated: true,
      dimensions: [
        {
          id: 'INDICATOR',
          name: 'Indicator',
          position: 0,
          codelist: [{ id: 'NGDP_RPCH', name: 'GDP growth' }],
          codelist_truncated: true,
          unfiltered_count: 80,
          matched_count: 80,
          returned_count: 50,
          offset: 0,
          next_offset: 50,
        },
      ],
      source: 'Source: International Monetary Fund, World Economic Outlook, https://data.imf.org/',
    };
    const blocks = imfGetDatabase.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('dimension_id="INDICATOR"');
    expect(text).toContain('offset=50');
  });

  // -------------------------------------------------------------------------
  // #24: dataflow-list failures are declared and not relabeled
  // -------------------------------------------------------------------------

  it('#24 declares dataflow_list_unavailable alongside structure_unavailable', () => {
    const entry = imfGetDatabase.errors?.find((e) => e.reason === 'dataflow_list_unavailable');
    expect(entry?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(entry?.retryable).toBe(true);
  });

  it('#24 keeps the dataflow_list_unavailable reason instead of relabeling it structure_unavailable', async () => {
    mockSvc.findDataflow.mockRejectedValue(dataflowListUnavailable());
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO' });

    const err = await captureMcpError(() => imfGetDatabase.handler(input, ctx));

    expect(err.data?.reason).toBe('dataflow_list_unavailable');
    expect(err.data?.recovery).toMatchObject({ hint: expect.stringContaining('Retry') });
    expect(JSON.stringify({ message: err.message, data: err.data })).not.toContain('/structure/');
  });

  it('#24 keeps dataflow_list_unavailable from the structure lookup', async () => {
    mockSvc.fetchDataflowStructure.mockRejectedValue(dataflowListUnavailable());
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const input = imfGetDatabase.input.parse({ dataflow_id: 'WEO' });

    const err = await captureMcpError(() => imfGetDatabase.handler(input, ctx));

    expect(err.data?.reason).toBe('dataflow_list_unavailable');
    expect(err.data?.recovery).toMatchObject({ hint: expect.stringContaining('Retry') });
  });

  // -------------------------------------------------------------------------
  // #54: codelist_filter matches every word, not one literal substring
  // -------------------------------------------------------------------------

  /** A slice of the live WEO INDICATOR codelist, labels verbatim, in codelist order. */
  const WEO_INDICATORS = [
    { id: 'NGDP_RPCHMK', name: 'Gross domestic product (GDP), Constant prices, Percent' },
    { id: 'NGDP_RPCH', name: 'Gross domestic product (GDP), Constant prices, Percent change' },
    { id: 'NGDP_R', name: 'Gross domestic product (GDP), Constant prices, Domestic currency' },
    {
      id: 'NGDPRPC',
      name: 'Gross domestic product (GDP), Constant prices, Per capita, Domestic currency',
    },
    {
      id: 'NGDPRPPPPC',
      name: 'Gross domestic product (GDP), Constant prices, Per capita, purchasing power parity (PPP) international dollar, ICP benchmark 2021',
    },
    { id: 'NGDPD', name: 'Gross domestic product (GDP), Current prices, US dollar' },
    { id: 'NGDP_D', name: 'Gross domestic product (GDP), Price deflator, Index' },
    { id: 'NGDP', name: 'Gross domestic product (GDP), Current prices, Domestic currency' },
    { id: 'LUR', name: 'Unemployment rate' },
    { id: 'GGXWDG_NGDP', name: 'Gross debt, General government, Percent of GDP' },
    { id: 'PCPI', name: 'All Items, Consumer price index (CPI), Period average' },
    { id: 'PCPIE', name: 'All Items, Consumer price index (CPI), End-of-period (EoP)' },
    {
      id: 'PCPIPCH',
      name: 'All Items, Consumer price index (CPI), Period average, percent change',
    },
    {
      id: 'PCPIEPCH',
      name: 'All Items, Consumer price index (CPI), End-of-period (EoP), percent change',
    },
  ];

  /**
   * A slice of the live WEO COUNTRY codelist: the five "St." entries, plus names
   * that hold "st" without the dot — the ones a punctuation-stripping matcher
   * would wrongly pull in.
   */
  const WEO_COUNTRIES = [
    { id: 'USA', name: 'United States' },
    { id: 'AUT', name: 'Austria' },
    { id: 'CRI', name: 'Costa Rica' },
    { id: 'EST', name: 'Estonia, Republic of' },
    { id: 'SHN', name: 'St. Helena' },
    { id: 'KNA', name: 'St. Kitts and Nevis' },
    { id: 'LCA', name: 'St. Lucia' },
    { id: 'SPM', name: 'St. Pierre and Miquelon' },
    { id: 'VCT', name: 'St. Vincent and the Grenadines' },
  ];

  const CONSTANT_PRICES_CODES = ['NGDP_RPCHMK', 'NGDP_RPCH', 'NGDP_R', 'NGDPRPC', 'NGDPRPPPPC'];

  const WEO_LIKE_STRUCTURE = {
    ...MOCK_STRUCTURE,
    dimensions: [
      { id: 'COUNTRY', name: 'Country', position: 0, codelist: WEO_COUNTRIES },
      { id: 'INDICATOR', name: 'Indicator', position: 1, codelist: WEO_INDICATORS },
      { id: 'FREQUENCY', name: 'Frequency', position: 2, codelist: [{ id: 'A', name: 'Annual' }] },
    ],
  };

  /** Matched code IDs per dimension for one codelist_filter, through the handler. */
  const matchedIds = async (codelistFilter: string, extra: Record<string, unknown> = {}) => {
    mockSvc.fetchDataflowStructure.mockResolvedValue(WEO_LIKE_STRUCTURE);
    const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
    const result = await imfGetDatabase.handler(
      imfGetDatabase.input.parse({ dataflow_id: 'WEO', codelist_filter: codelistFilter, ...extra }),
      ctx,
    );
    return {
      ids: Object.fromEntries(
        result.dimensions.map((dimension) => [
          dimension.id,
          dimension.codelist.map((code) => code.id),
        ]),
      ),
      result,
      notice: getEnrichment(ctx).notice as string | undefined,
    };
  };

  it.each([
    ['Constant prices', { COUNTRY: [], INDICATOR: CONSTANT_PRICES_CODES, FREQUENCY: [] }],
    ['CPI', { COUNTRY: [], INDICATOR: ['PCPI', 'PCPIE', 'PCPIPCH', 'PCPIEPCH'], FREQUENCY: [] }],
    ['NGDP_RPCH', { COUNTRY: [], INDICATOR: ['NGDP_RPCHMK', 'NGDP_RPCH'], FREQUENCY: [] }],
    ['St.', { COUNTRY: ['SHN', 'KNA', 'LCA', 'SPM', 'VCT'], INDICATOR: [], FREQUENCY: [] }],
  ])('#54 returns exactly the matches a filter already had: %s', async (filter, expected) => {
    const { ids } = await matchedIds(filter);

    expect(ids).toEqual(expected);
  });

  it('#54 matches a filter made only of commas literally', async () => {
    const { ids } = await matchedIds(',');

    // Every label carrying a comma, and nothing else — LUR, Annual, and the
    // comma-free country names drop out exactly as they do today.
    expect(ids).toEqual({
      COUNTRY: ['EST'],
      INDICATOR: WEO_INDICATORS.filter((code) => code.id !== 'LUR').map((code) => code.id),
      FREQUENCY: [],
    });
  });

  it.each([
    ['GDP constant prices', CONSTANT_PRICES_CODES],
    ['Gross domestic product, constant', CONSTANT_PRICES_CODES],
    ['prices constant GDP', CONSTANT_PRICES_CODES],
    // The code sits in the ID and the word in the name — tokens may match different fields.
    ['NGDP_RPCH percent', ['NGDP_RPCHMK', 'NGDP_RPCH']],
  ])(
    '#54 keeps a code when every word of %s appears in its ID or name',
    async (filter, expected) => {
      const { ids } = await matchedIds(filter);

      expect(ids).toEqual({ COUNTRY: [], INDICATOR: expected, FREQUENCY: [] });
    },
  );

  it('#54 carries a multi-word match through structuredContent and content[]', async () => {
    mockSvc.fetchDataflowStructure.mockResolvedValue(WEO_LIKE_STRUCTURE);
    const response = await runToolContract(imfGetDatabase, {
      dataflow_id: 'WEO',
      codelist_filter: '  GDP constant prices  ',
    });
    const structured = response.structuredContent as {
      codelist_filter: string;
      notice?: string;
      dimensions: Array<{ id: string; matched_count: number; codelist: Array<{ id: string }> }>;
    };
    const text = (response.content as Array<{ text?: string }>)
      .map((block) => block.text ?? '')
      .join('\n');

    expect(structured.codelist_filter).toBe('GDP constant prices');
    expect(structured.notice).toBeUndefined();
    const indicator = structured.dimensions.find((dimension) => dimension.id === 'INDICATOR');
    expect(indicator?.matched_count).toBe(5);
    expect(indicator?.codelist.map((code) => code.id)).toEqual(CONSTANT_PRICES_CODES);
    expect(text).toContain('**Codelist filter:** `GDP constant prices`');
    for (const id of CONSTANT_PRICES_CODES) expect(text).toContain(`\`${id}\``);
    expect(text).not.toContain('`NGDPD`');
  });

  it('#54 filters availability coverage with the same every-word rule', async () => {
    mockSvc.fetchDataflowAvailability.mockResolvedValue({
      ...MOCK_AVAILABILITY,
      available_codes: {
        COUNTRY: ['USA', 'LCA'],
        INDICATOR: ['NGDP_RPCH', 'NGDP_R', 'NGDPD', 'LUR'],
        FREQUENCY: ['A'],
      },
    });

    const { ids, result } = await matchedIds('GDP constant prices', { available_only: true });

    expect(ids).toEqual({ COUNTRY: [], INDICATOR: ['NGDP_RPCH', 'NGDP_R'], FREQUENCY: [] });
    expect(result.dimensions.find((dimension) => dimension.id === 'INDICATOR')).toMatchObject({
      available_count: 4,
      unfiltered_count: 4,
      matched_count: 2,
    });
  });

  it('#54 counts and pages a multi-word match after filtering', async () => {
    const page = (offset: number) =>
      matchedIds('GDP constant prices', { dimension_id: 'INDICATOR', limit: 2, offset });

    const first = await page(0);
    const middle = await page(2);
    const final = await page(4);
    const pastEnd = await page(6);

    expect(first.result.dimensions[0]).toMatchObject({
      unfiltered_count: WEO_INDICATORS.length,
      matched_count: 5,
      returned_count: 2,
      codelist_truncated: true,
      next_offset: 2,
    });
    expect(middle.result.dimensions[0]).toMatchObject({ returned_count: 2, next_offset: 4 });
    expect(final.result.dimensions[0]).toMatchObject({ returned_count: 1, offset: 4 });
    expect(final.result.dimensions[0]).not.toHaveProperty('next_offset');
    expect([
      ...first.result.dimensions[0]!.codelist,
      ...middle.result.dimensions[0]!.codelist,
      ...final.result.dimensions[0]!.codelist,
    ]).toEqual(WEO_INDICATORS.filter((code) => CONSTANT_PRICES_CODES.includes(code.id)));
    expect(pastEnd.result.dimensions[0]).toMatchObject({ returned_count: 0, matched_count: 5 });
    expect(pastEnd.notice).toContain('past the end');
  });

  it('#54 needs every word — one missing word empties the match and the notice says so', async () => {
    mockSvc.fetchDataflowStructure.mockResolvedValue(WEO_LIKE_STRUCTURE);
    // "constant" and "prices" both match; "quarterly" matches nothing.
    const response = await runToolContract(imfGetDatabase, {
      dataflow_id: 'WEO',
      codelist_filter: 'constant prices quarterly',
    });
    const structured = response.structuredContent as {
      notice: string;
      dimensions: Array<{ matched_count: number }>;
    };
    const text = (response.content as Array<{ text?: string }>)
      .map((block) => block.text ?? '')
      .join('\n');

    expect(structured.dimensions.every((dimension) => dimension.matched_count === 0)).toBe(true);
    expect(structured.notice).toContain('"constant prices quarterly"');
    expect(structured.notice).toContain('fewer or shorter words');
    expect(structured.notice).not.toContain('substring');
    expect(text).toContain('fewer or shorter words');
  });

  // -------------------------------------------------------------------------
  // #52: dataflow_id resolves case-insensitively to the catalog spelling
  // -------------------------------------------------------------------------

  /** Echoes the id it was asked for, as the pre-#52 service did with its argument. */
  const structureEchoingArgument = (dataflowId: string) =>
    Promise.resolve({ ...MOCK_STRUCTURE, dataflowId });

  it('#52 resolves a lowercase dataflow_id and uses the catalog spelling downstream and in the echo', async () => {
    mockSvc.fetchDataflowStructure.mockImplementation(structureEchoingArgument);

    const response = await runToolContract(imfGetDatabase, { dataflow_id: 'weo' });
    const text = (response.content as Array<{ text?: string }>)
      .map((block) => block.text ?? '')
      .join('\n');

    expect(mockSvc.findDataflow).toHaveBeenCalledWith(
      'weo',
      undefined,
      undefined,
      expect.anything(),
    );
    expect(mockSvc.fetchDataflowStructure).toHaveBeenCalledWith(
      'WEO',
      'IMF.RES',
      '9.0.0',
      expect.anything(),
    );
    expect((response.structuredContent as { dataflow_id: string }).dataflow_id).toBe('WEO');
    expect(text).toContain('**Dataflow:** WEO |');
    expect(text).not.toContain('weo');
  });

  it('#52 names the catalog spelling when availability fails for a lowercase dataflow_id', async () => {
    mockSvc.fetchDataflowStructure.mockImplementation(structureEchoingArgument);
    mockSvc.fetchDataflowAvailability.mockRejectedValue(new Error('malformed coverage'));

    const err = await captureMcpError(() =>
      imfGetDatabase.handler(
        imfGetDatabase.input.parse({ dataflow_id: 'weo', available_only: true }),
        createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors }),
      ),
    );

    expect(err.data?.reason).toBe('availability_unavailable');
    expect(err.message).toBe("Availability coverage is unavailable for dataflow 'WEO'");
    expect(mockSvc.fetchDataflowAvailability.mock.calls[0]?.[0]).toEqual(MOCK_DATAFLOW);
  });

  it('#52 dataflow_id describes no case sensitivity', () => {
    expect(imfGetDatabase.input.shape.dataflow_id.description).not.toContain('Case-sensitive');
  });

  // -------------------------------------------------------------------------
  // #67: a blank optional input is unset
  // -------------------------------------------------------------------------

  describe('#67 blank optional inputs', () => {
    const declaredNotFoundRecovery = () =>
      imfGetDatabase.errors?.find((entry) => entry.reason === 'dataflow_not_found')?.recovery ?? '';
    const callAndCapture = async (args: Record<string, unknown>) => {
      mockSvc.findDataflow.mockClear();
      mockSvc.fetchDataflowStructure.mockClear();
      const response = await runToolContract(imfGetDatabase, { dataflow_id: 'WEO', ...args });
      return {
        response,
        find: mockSvc.findDataflow.mock.calls.map((call) => call.slice(0, 3)),
        structure: mockSvc.fetchDataflowStructure.mock.calls.map((call) => call.slice(0, 3)),
      };
    };
    const expectSameAs = async (
      sentArgs: Record<string, unknown>,
      omittedArgs: Record<string, unknown>,
    ) => {
      const omitted = await callAndCapture(omittedArgs);
      const sent = await callAndCapture(sentArgs);
      expect(sent.response.isError).toBeFalsy();
      expect(sent.response.structuredContent).toEqual(omitted.response.structuredContent);
      expect(sent.response.content).toEqual(omitted.response.content);
      expect(sent.find).toEqual(omitted.find);
      expect(sent.structure).toEqual(omitted.structure);
      return sent;
    };

    it.each(
      ['agency_id', 'version', 'codelist_filter', 'dimension_id', 'available_only'].flatMap(
        (field) => ['', '   '].map((blank) => [field, blank]),
      ),
    )('reads %s: %j exactly as if it were omitted', async (field, blank) => {
      const sent = await expectSameAs({ [field]: blank }, {});
      expect(sent.find).toEqual([['WEO', undefined, undefined]]);
      expect(sent.response.structuredContent).not.toHaveProperty('codelist_filter');
      expect(sent.response.structuredContent).not.toHaveProperty('dimension_id');
    });

    it('returns the all-dimension preview for a blank dimension_id with blank paging', async () => {
      const sent = await expectSameAs({ dimension_id: '', limit: '', offset: '  ' }, {});
      expect(
        (sent.response.structuredContent as { dimensions: unknown[] }).dimensions,
      ).toHaveLength(3);
    });

    it('reads blank paging on a selected dimension as the default page', async () => {
      await expectSameAs(
        { dimension_id: 'COUNTRY', limit: '', offset: '   ' },
        { dimension_id: 'COUNTRY' },
      );
    });

    it('keeps reading limit "1" and offset "1" as numbers', async () => {
      const sent = await expectSameAs(
        { dimension_id: 'COUNTRY', limit: '1', offset: '1' },
        { dimension_id: 'COUNTRY', limit: 1, offset: 1 },
      );
      expect(sent.response.structuredContent).toMatchObject({
        dimensions: [{ id: 'COUNTRY', offset: 1, returned_count: 1, codelist: [{ id: 'GBR' }] }],
      });
    });

    it.each([
      ['limit', '01'],
      ['limit', '1e3'],
      ['offset', '01'],
    ])('still rejects %s %j before any upstream call', async (field, sent) => {
      const { response, find } = await callAndCapture({ dimension_id: 'COUNTRY', [field]: sent });

      expect(response.isError).toBe(true);
      expect((response.structuredContent as { error: { code: number } }).error.code).toBe(
        JsonRpcErrorCode.InvalidParams,
      );
      expect(find).toEqual([]);
    });

    it('still requires dimension_id for a non-blank limit or offset', async () => {
      const { response, find } = await callAndCapture({ dimension_id: '  ', limit: 10 });
      const text = (response.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('');

      // The blank dimension_id reads as unset, so the missing-dimension rule rejects it.
      expect(response.isError).toBe(true);
      expect((response.structuredContent as { error: { code: number } }).error.code).toBe(
        JsonRpcErrorCode.InvalidParams,
      );
      expect(text).toContain('dimension_id is required when limit or offset is provided.');
      expect(find).toEqual([]);
    });

    it('still fails dimension_not_found for a non-blank unknown dimension_id', async () => {
      const { response } = await callAndCapture({ dimension_id: 'NOPE' });

      expect(
        (response.structuredContent as { error: { data: { reason: string } } }).error.data.reason,
      ).toBe('dimension_not_found');
    });

    it('resolves the DSD under the catalog agency and version, not the input spelling', async () => {
      const { response, find, structure } = await callAndCapture({
        agency_id: 'imf.res',
        version: ' 9.0.0 ',
      });

      expect(response.isError).toBeFalsy();
      expect(find).toEqual([['WEO', 'imf.res', ' 9.0.0 ']]);
      expect(structure).toEqual([['WEO', 'IMF.RES', '9.0.0']]);
    });

    it('fails dataflow_not_found with the message naming where the id exists', async () => {
      mockSvc.findDataflow.mockResolvedValue(undefined);
      const miss =
        "Dataflow 'WEO' not found under version '9.0.1'. It exists under IMF.RES 9.0.0 — omit agency_id and version to use it.";
      const hint = 'Keep dataflow_id as it is; only agency_id and version missed.';
      mockSvc.describeDataflowMiss.mockResolvedValue({ message: miss, hint });

      const { response, structure } = await callAndCapture({ version: '9.0.1' });
      const error = (
        response.structuredContent as {
          error: { message: string; data: { reason: string; recovery?: unknown } };
        }
      ).error;
      const text = (response.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('');

      expect(error.data.reason).toBe('dataflow_not_found');
      expect(error.message).toBe(miss);
      // The message already carries the fix, so the static recovery is not appended to it.
      expect(error.data.recovery).toEqual({ hint });
      expect(text).not.toContain(declaredNotFoundRecovery());
      expect(text.split('omit agency_id and version')).toHaveLength(2);
      expect(mockSvc.describeDataflowMiss).toHaveBeenCalledWith(
        'WEO',
        undefined,
        '9.0.1',
        expect.anything(),
      );
      expect(structure).toEqual([]);
    });

    it('keeps the declared dataflow_not_found recovery when the id exists nowhere', async () => {
      mockSvc.findDataflow.mockResolvedValue(undefined);

      const { response } = await callAndCapture({ dataflow_id: 'NOPE' });
      const error = (
        response.structuredContent as { error: { message: string; data: { recovery?: unknown } } }
      ).error;
      const text = (response.content as Array<{ text?: string }>).map((b) => b.text ?? '').join('');

      expect(error.message).toBe("Dataflow 'NOPE' not found");
      expect(error.data.recovery).toEqual({ hint: declaredNotFoundRecovery() });
      expect(text).toContain(declaredNotFoundRecovery());
    });

    it('offers no blank as an input in any field description', () => {
      for (const [field, schema] of Object.entries(imfGetDatabase.input.shape)) {
        expect(schema.description ?? '', field).not.toMatch(/blank|empty string|''|""/i);
      }
    });
  });

  // -------------------------------------------------------------------------
  // #65: a limit above the per-call cap serves the cap and says so
  // -------------------------------------------------------------------------

  describe('#65 limit above the per-call cap', () => {
    /** Longer than any codelist a catalog dimension uses (`SDG` `CUST_BREAKDOWN`, 5,001, 2026-12-15). */
    const LONG_CODELIST = Array.from({ length: 5_594 }, (_, index) => ({
      id: `C${String(index).padStart(4, '0')}`,
      name: `Country ${index}`,
    }));
    const serveCodes = (count: number) =>
      mockSvc.fetchDataflowStructure.mockResolvedValue({
        ...MOCK_STRUCTURE,
        dimensions: [
          {
            id: 'COUNTRY',
            name: 'Country',
            position: 0,
            codelist: LONG_CODELIST.slice(0, count),
          },
          ...MOCK_STRUCTURE.dimensions.slice(1),
        ],
      });
    const textOf = (response: Awaited<ReturnType<typeof runToolContract>>) =>
      (response.content as Array<{ text?: string }>).map((block) => block.text ?? '').join('\n');

    beforeEach(() => {
      serveCodes(LONG_CODELIST.length);
    });

    it('serves 5,250 of 5,594 codes, echoes requested and applied limit, and names offset=5250', async () => {
      const response = await runToolContract(imfGetDatabase, {
        dataflow_id: 'WEO',
        dimension_id: 'COUNTRY',
        limit: 5_251,
      });
      const structured = response.structuredContent as Record<string, unknown> & {
        dimensions: Array<Record<string, unknown> & { codelist: unknown[] }>;
      };
      const text = textOf(response);

      expect(response.isError).toBeFalsy();
      expect(structured).toMatchObject({
        truncated: true,
        requested_limit: 5_251,
        applied_limit: 5_250,
      });
      expect(structured.dimensions[0]?.codelist).toHaveLength(5_250);
      expect(structured.dimensions[0]).toMatchObject({
        matched_count: 5_594,
        returned_count: 5_250,
        next_offset: 5_250,
        codelist_truncated: true,
      });
      expect(text).toContain('**requested_limit:** 5251');
      expect(text).toContain('**applied_limit:** 5250');
      expect(text).toContain(
        '_(more matches remain — call imf_get_database with dimension_id="COUNTRY" and offset=5250; each call returns at most 5250 codes)_',
      );
    });

    it('echoes from one past the cap, and not at it', async () => {
      const atCap = await runToolContract(imfGetDatabase, {
        dataflow_id: 'WEO',
        dimension_id: 'COUNTRY',
        limit: 5_250,
      });
      const pastCap = await runToolContract(imfGetDatabase, {
        dataflow_id: 'WEO',
        dimension_id: 'COUNTRY',
        limit: '5251',
      });

      expect(atCap.structuredContent).not.toHaveProperty('requested_limit');
      expect(atCap.structuredContent).not.toHaveProperty('applied_limit');
      expect(pastCap.structuredContent).toMatchObject({
        requested_limit: 5_251,
        applied_limit: 5_250,
        dimensions: [{ returned_count: 5_250 }],
      });
    });

    it('serves the last page under a capped limit without a next_offset', async () => {
      const response = await runToolContract(imfGetDatabase, {
        dataflow_id: 'WEO',
        dimension_id: 'COUNTRY',
        limit: 50_000,
        offset: 5_250,
      });

      expect(response.structuredContent).toMatchObject({
        truncated: true,
        requested_limit: 50_000,
        applied_limit: 5_250,
        dimensions: [{ returned_count: 344, offset: 5_250, matched_count: 5_594 }],
      });
      expect(
        (response.structuredContent as { dimensions: Array<Record<string, unknown>> })
          .dimensions[0],
      ).not.toHaveProperty('next_offset');
    });

    it('still requires dimension_id for a limit above the cap', () => {
      expect(() => imfGetDatabase.input.parse({ dataflow_id: 'WEO', limit: 5_251 })).toThrow();
    });

    it.each([
      [0, 'too_small'],
      [-1, 'too_small'],
      [1.5, 'invalid_type'],
      [true, 'invalid_type'],
    ])('still rejects limit %s as %s before any upstream call', async (limit, issueCode) => {
      const response = await runToolContract(imfGetDatabase, {
        dataflow_id: 'WEO',
        dimension_id: 'COUNTRY',
        limit: limit as number,
      });

      expect(contractError(response).data?.issues).toEqual([
        expect.objectContaining({ code: issueCode, path: ['limit'] }),
      ]);
      expect(mockSvc.findDataflow).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // #92: a whole codelist in one call, and IMF_CLAMP_LIMITS=false
    // -----------------------------------------------------------------------

    const page = async (args: Record<string, unknown>) => {
      const response = await runToolContract(imfGetDatabase, {
        dataflow_id: 'WEO',
        dimension_id: 'COUNTRY',
        ...args,
      });
      const output = imfGetDatabase.output.parse(response.structuredContent);
      return { response, dimension: output.dimensions[0]!, text: textOf(response) };
    };

    it('#92 returns all 344 WEO countries at limit 50,000, reduced but complete', async () => {
      serveCodes(344);
      const { response, dimension, text } = await page({ limit: 50_000 });

      expect(dimension.codelist).toHaveLength(344);
      expect(dimension).not.toHaveProperty('next_offset');
      expect(response.structuredContent).toMatchObject({
        truncated: false,
        requested_limit: 50_000,
        applied_limit: 5_250,
      });
      expect(text).toContain('- `C0343` — Country 343');
      expect(text).not.toContain('more matches remain');
    });

    it('#92 returns 201 of 344 at limit 201 with no reduction fields', async () => {
      serveCodes(344);
      const { response, dimension } = await page({ limit: 201 });

      expect(dimension).toMatchObject({ returned_count: 201, next_offset: 201 });
      expect(response.structuredContent).not.toHaveProperty('requested_limit');
      expect(response.structuredContent).not.toHaveProperty('applied_limit');
    });

    it('#92 returns all 5,001 codes of the longest codelist a dimension uses', async () => {
      serveCodes(5_001);
      const { response, dimension } = await page({ limit: 5_001 });

      expect(dimension.codelist).toHaveLength(5_001);
      expect(dimension).not.toHaveProperty('next_offset');
      expect(response.structuredContent).not.toHaveProperty('requested_limit');
    });

    it('#92 reaches every code once, in order, by following next_offset from a reduced page', async () => {
      const first = await page({ limit: 5_251 });
      const second = await page({ limit: 5_251, offset: first.dimension.next_offset });

      expect([...first.dimension.codelist, ...second.dimension.codelist]).toEqual(LONG_CODELIST);
      expect(first.dimension.unfiltered_count).toBe(second.dimension.unfiltered_count);
      expect(second.dimension).not.toHaveProperty('next_offset');
    });

    it('#92 keeps previews at 50 codes without dimension_id', async () => {
      const response = await runToolContract(imfGetDatabase, { dataflow_id: 'WEO' });

      expect(response.structuredContent).toMatchObject({
        dimensions: [{ returned_count: 50, next_offset: 50, matched_count: 5_594 }, {}, {}],
      });
    });

    it('#92 logs one reduction per reduced call', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: imfGetDatabase.errors });
      for (const limit of [5_251, 5_250]) {
        await imfGetDatabase.handler(
          imfGetDatabase.input.parse({ dataflow_id: 'WEO', dimension_id: 'COUNTRY', limit }),
          ctx,
        );
      }

      expect(
        (ctx.log as MockContextLogger).calls.filter(
          (call) => call.msg === 'Count input reduced to its cap',
        ),
      ).toEqual([
        expect.objectContaining({ data: { input: 'limit', requested: 5_251, cap: 5_250 } }),
      ]);
    });

    it('#92 advertises no limit maximum and says a larger value is reduced', () => {
      const limit = z.toJSONSchema(imfGetDatabase.input).properties
        ?.limit as z.core.JSONSchema.Schema;

      expect(limit).toMatchObject({ type: 'integer', minimum: 1 });
      expect(limit).not.toHaveProperty('maximum');
      expect(limit.description).toContain(
        'a larger limit returns 5,250 and echoes requested_limit',
      );
      expect(JSON.stringify(z.toJSONSchema(imfGetDatabase.output))).toContain(
        'bounded page of up to 5,250 entries',
      );
    });

    it('#92 with IMF_CLAMP_LIMITS=false advertises and enforces 5,250, and promises no reduction', async () => {
      vi.resetModules();
      vi.stubEnv('IMF_CLAMP_LIMITS', 'false');
      try {
        const { imfGetDatabase: strict } = await import(
          '@/mcp-server/tools/definitions/imf-get-database.tool.js'
        );
        const limit = z.toJSONSchema(strict.input).properties?.limit as z.core.JSONSchema.Schema;
        const args = { dataflow_id: 'WEO', dimension_id: 'COUNTRY' };

        expect(limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 5_250 });
        expect(limit.description).toContain('from 1 to 5,250');
        expect(limit.description).not.toContain('requested_limit');
        const response = await runToolContract(strict, { ...args, limit: 5_251 });
        expect(contractError(response).data?.issues).toEqual([
          expect.objectContaining({ code: 'too_big', path: ['limit'] }),
        ]);
        expect(strict.input.parse({ ...args, limit: 5_250 }).limit).toBe(5_250);
        expect(strict.input.parse({ ...args, limit: '' }).limit).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
        vi.resetModules();
      }
    });
  });
});
