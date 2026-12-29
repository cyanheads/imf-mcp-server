/**
 * @fileoverview Tests for the imf_dataframe_query tool.
 * @module tests/tools/imf-dataframe-query.tool.test
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanvasRegistry, DataCanvas, DuckdbProvider } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureMcpError, contractError } from '../helpers/errors.js';
import { fencedCodeBlock } from '../helpers/markdown-table.js';

vi.mock('@/services/canvas/canvas-accessor.js', () => ({
  getCanvas: vi.fn(),
}));

import { imfDataframeQuery } from '@/mcp-server/tools/definitions/imf-dataframe-query.tool.js';
import { getCanvas } from '@/services/canvas/canvas-accessor.js';

const MOCK_ROWS = [
  { time_period: '2020', value: 3.5, status: null },
  { time_period: '2021', value: 5.1, status: 'E' },
];

/**
 * A canvas id the registry does not hold, in the shape `CanvasIdSchema`
 * advertises — 10 characters from `[A-Za-z0-9_-]`. It has to be well-formed:
 * a malformed id is rejected at argument validation and never reaches the
 * handler, so a badly-shaped literal here would test the schema, not the miss.
 */
const EXPIRED_CANVAS_ID = 'cv0expired';

/** Read the payload through the same fence boundaries a CommonMark renderer uses. */
function parseFormattedResult(text: string): unknown {
  const { lines, closed } = fencedCodeBlock(text);
  expect(closed).toBe(true);
  return JSON.parse(lines.join('\n'));
}

/** Wire a canvas whose `query()` resolves or rejects with the supplied outcome. */
function mockCanvasQuery(outcome: { resolve: unknown } | { reject: unknown }) {
  const query =
    'resolve' in outcome
      ? vi.fn().mockResolvedValue(outcome.resolve)
      : vi.fn().mockRejectedValue(outcome.reject);
  (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
    acquire: vi.fn().mockResolvedValue({ canvasId: 'canvas-abc', query }),
  });
  return query;
}

describe('imfDataframeQuery', () => {
  beforeEach(() => {
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
  });

  it('throws ctx.fail("canvas_not_found") when canvas is disabled', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfDataframeQuery.errors });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: 'SELECT * FROM spilled_abc123',
    });

    await expect(imfDataframeQuery.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'canvas_not_found' },
    });
  });

  it('throws ctx.fail("invalid_sql") for DML even when canvas is disabled', async () => {
    // Canvas is not enabled — SQL validation must fire before the canvas check.
    const ctx = createMockContext({ tenantId: 'test', errors: imfDataframeQuery.errors });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: 'DROP TABLE spilled_abc123',
    });

    await expect(imfDataframeQuery.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_sql' },
    });
  });

  it('throws ctx.fail("invalid_sql") for INSERT even when canvas is disabled', async () => {
    const ctx = createMockContext({ tenantId: 'test', errors: imfDataframeQuery.errors });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: 'INSERT INTO foo VALUES (1)',
    });

    await expect(imfDataframeQuery.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_sql' },
    });
  });

  it('throws ctx.fail("canvas_not_found") when canvas.acquire fails', async () => {
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
      acquire: vi.fn().mockRejectedValue(new Error('expired')),
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfDataframeQuery.errors });
    const input = imfDataframeQuery.input.parse({
      canvas_id: EXPIRED_CANVAS_ID,
      sql: 'SELECT * FROM spilled_abc123',
    });

    await expect(imfDataframeQuery.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'canvas_not_found' },
    });
  });

  it('executes SELECT and returns rows', async () => {
    const mockInstance = {
      canvasId: 'canvas-abc',
      query: vi
        .fn()
        .mockResolvedValue({ rows: MOCK_ROWS, rowCount: 2, columns: ['time_period', 'value'] }),
    };
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
      acquire: vi.fn().mockResolvedValue(mockInstance),
    });

    const ctx = createMockContext({ tenantId: 'test', errors: imfDataframeQuery.errors });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: 'SELECT time_period, value FROM spilled_abc123 ORDER BY time_period',
    });
    const result = await imfDataframeQuery.handler(input, ctx);

    expect(result.row_count).toBe(2);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]).toEqual({ time_period: '2020', value: 3.5, status: null });
  });

  it('accepts SELECT with leading whitespace', async () => {
    const mockInstance = {
      canvasId: 'canvas-abc',
      query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    };
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue({
      acquire: vi.fn().mockResolvedValue(mockInstance),
    });

    const ctx = createMockContext({ tenantId: 'test', errors: imfDataframeQuery.errors });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: '  SELECT count(*) FROM spilled_abc123',
    });

    await expect(imfDataframeQuery.handler(input, ctx)).resolves.toBeDefined();
  });

  it('formats ordinary rows as a Markdown table', () => {
    const result = { rows: MOCK_ROWS, row_count: 2, truncated: false };
    const [block] = imfDataframeQuery.format!(result);
    expect(block?.type === 'text' && block.text.split('\n')).toEqual([
      '**2 rows**',
      '',
      '| time_period | value | status |',
      '| :--- | :--- | :--- |',
      '| 2020 | 3.5 | — |',
      '| 2021 | 5.1 | E |',
    ]);
  });

  it('canvas_not_found recovery tells caller to re-run imf_query_dataset', () => {
    // Verify the error contract recovery no longer includes the provider hint
    const recovery =
      imfDataframeQuery.errors?.find((e) => e.reason === 'canvas_not_found')?.recovery ?? '';
    expect(recovery).toContain('imf_query_dataset');
    expect(recovery).not.toContain('CANVAS_PROVIDER_TYPE');
  });

  // -------------------------------------------------------------------------
  // #16: DataCanvas truncation is surfaced, not swallowed
  // -------------------------------------------------------------------------

  it('#16 surfaces truncated=true when DataCanvas caps the result', async () => {
    // DataCanvas sets truncated without reporting a pre-cap total. The server's
    // row_count remains the number of rows it actually returns.
    mockCanvasQuery({
      resolve: { rows: MOCK_ROWS, rowCount: MOCK_ROWS.length, truncated: true, columns: [] },
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfDataframeQuery.errors });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: 'SELECT * FROM spilled_abc123',
    });

    const result = await imfDataframeQuery.handler(input, ctx);
    expect(result.truncated).toBe(true);
    expect(result.row_count).toBe(MOCK_ROWS.length);
    expect(result.row_count).toBe(result.rows.length);
  });

  it('#16 reports truncated=false when DataCanvas omits the flag', async () => {
    mockCanvasQuery({ resolve: { rows: MOCK_ROWS, rowCount: 2, columns: [] } });
    const ctx = createMockContext({ tenantId: 'test', errors: imfDataframeQuery.errors });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: 'SELECT * FROM spilled_abc123',
    });

    const result = await imfDataframeQuery.handler(input, ctx);
    expect(result.truncated).toBe(false);
  });

  it('#16 format() tells the caller the result is capped and how to page it', () => {
    const text = (
      imfDataframeQuery.format!({
        rows: MOCK_ROWS as Array<Record<string, unknown>>,
        row_count: 10_000,
        truncated: true,
      })[0] as { text: string }
    ).text;

    expect(text).toMatch(/truncated/i);
    expect(text).toContain('capped');
    expect(text).toContain('ORDER BY');
    expect(text).toContain('OFFSET');
  });

  it('#16 format() adds no truncation note when the result is complete', () => {
    const text = (
      imfDataframeQuery.format!({
        rows: MOCK_ROWS as Array<Record<string, unknown>>,
        row_count: 2,
        truncated: false,
      })[0] as { text: string }
    ).text;

    // A complete result says nothing about truncation — the common case stays quiet.
    expect(text).not.toContain('**Truncated**');
    expect(text).not.toContain('capped');
    expect(text).not.toContain('OFFSET');
  });

  it('#16 row_count description does not claim a pre-cap total', () => {
    const description = imfDataframeQuery.output.shape.row_count.description ?? '';
    expect(description).not.toMatch(/before the cap|may exceed/i);
    expect(description).toMatch(/materialized/i);
  });

  it('#38 reports an exhausted empty page as complete', async () => {
    mockCanvasQuery({ resolve: { rows: [], rowCount: 0, truncated: false, columns: [] } });
    const ctx = createMockContext({ tenantId: 'test', errors: imfDataframeQuery.errors });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: 'SELECT * FROM spilled_abc123 ORDER BY series_key LIMIT 100 OFFSET 10000',
    });

    const result = await imfDataframeQuery.handler(input, ctx);
    const text = (imfDataframeQuery.format!(result)[0] as { text: string }).text;

    expect(result).toEqual({ rows: [], row_count: 0, truncated: false });
    expect(text).not.toContain('OFFSET');
    expect(text).not.toContain('**Truncated**');
  });

  // -------------------------------------------------------------------------
  // #17: missing_table is translated into the tool's own contract
  // -------------------------------------------------------------------------

  it('#17 translates the canvas missing_table error into a declared reason', async () => {
    mockCanvasQuery({
      reject: new McpError(
        JsonRpcErrorCode.NotFound,
        'Canvas table "spilled_gone" does not exist. The table may have expired or been dropped — re-stage it or call describe() to inspect the canvas.',
        {
          reason: 'missing_table',
          tableName: 'spilled_gone',
          recovery: {
            hint: 'Re-stage the table via registerTable() or call describe() to see what tables are currently available.',
          },
        },
      ),
    });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: 'SELECT * FROM spilled_gone',
    });

    const call = await runToolContract(imfDataframeQuery, input, {
      context: { tenantId: 'test' },
    });
    const err = contractError(call);

    // Distinct from canvas_not_found — the canvas exists, the table does not.
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data?.reason).toBe('missing_table');
    expect(err.data?.tableName).toBe('spilled_gone');

    // Nothing the caller reads, on either surface, may name a framework method it cannot call.
    const wire = JSON.stringify(call);
    expect(wire).not.toContain('registerTable');
    expect(wire).not.toContain('describe()');
    expect(wire).toContain('imf_dataframe_describe');
    expect(wire).toContain('imf_query_dataset');
  });

  it('#17 advertises missing_table in the errors contract', () => {
    const entry = imfDataframeQuery.errors?.find((e) => e.reason === 'missing_table');
    expect(entry?.code).toBe(JsonRpcErrorCode.NotFound);
    expect(entry?.recovery).toContain('imf_dataframe_describe');
    expect(entry?.recovery).not.toContain('registerTable');
  });

  // -------------------------------------------------------------------------
  // #25: WITH … SELECT accepted; invalid_sql covers both rejection paths
  // -------------------------------------------------------------------------

  it('#25 accepts a WITH … SELECT common table expression', async () => {
    const query = mockCanvasQuery({ resolve: { rows: [], rowCount: 0, columns: [] } });
    const ctx = createMockContext({ tenantId: 'test', errors: imfDataframeQuery.errors });
    const sql =
      'WITH ranked AS (SELECT series_key, avg(value) AS avg_growth FROM spilled_abc123 GROUP BY 1) ' +
      'SELECT series_key, round(avg_growth, 2) FROM ranked ORDER BY avg_growth DESC LIMIT 5';
    const input = imfDataframeQuery.input.parse({ canvas_id: 'canvas-abc', sql });

    await expect(imfDataframeQuery.handler(input, ctx)).resolves.toBeDefined();
    // The statement reached the canvas verbatim — the local gate did not rewrite it.
    expect(query).toHaveBeenCalledWith(sql, expect.anything());
  });

  it('#25 accepts a lowercase, leading-whitespace CTE', async () => {
    mockCanvasQuery({ resolve: { rows: [], rowCount: 0, columns: [] } });
    const ctx = createMockContext({ tenantId: 'test', errors: imfDataframeQuery.errors });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: '\n  with r as (select 1 as x) select * from r',
    });

    await expect(imfDataframeQuery.handler(input, ctx)).resolves.toBeDefined();
  });

  it('#25 still rejects DML/DDL before canvas acquisition (#2 stays fixed)', async () => {
    // Canvas disabled — the local shape check must still produce invalid_sql.
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
    const ctx = createMockContext({ tenantId: 'test', errors: imfDataframeQuery.errors });

    for (const sql of [
      'DROP TABLE t',
      'INSERT INTO t VALUES (1)',
      'UPDATE t SET x = 1',
      'PRAGMA',
    ]) {
      const input = imfDataframeQuery.input.parse({ canvas_id: 'canvas-abc', sql });
      await expect(imfDataframeQuery.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_sql' },
      });
    }
  });

  it('#25 translates a SELECT-shaped prepare failure into invalid_sql with a recovery hint', async () => {
    mockCanvasQuery({
      reject: new McpError(
        JsonRpcErrorCode.ValidationError,
        'Canvas query failed to prepare: Binder Error: Referenced column "nope" not found in FROM clause!',
        { reason: 'invalid_sql', statementType: 'UNKNOWN', binderMessage: 'Binder Error' },
      ),
    });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: 'SELECT nope FROM spilled_abc123',
    });

    const err = contractError(
      await runToolContract(imfDataframeQuery, input, { context: { tenantId: 'test' } }),
    );

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data?.reason).toBe('invalid_sql');
    // The framework path previously arrived with no hint at all.
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('imf_dataframe_describe'),
    });
    // The binder detail the caller needs to fix the query survives.
    expect(err.message).toContain('nope');
  });

  it('#25 invalid_sql contract covers both the shape check and the prepare failure', () => {
    const entry = imfDataframeQuery.errors?.find((e) => e.reason === 'invalid_sql');
    expect(entry?.when).toMatch(/WITH/);
    expect(entry?.when).toMatch(/prepare/i);
    expect(entry?.recovery).toMatch(/WITH/);
  });

  it('#25 sql description and rejection message describe what is actually refused', async () => {
    expect(imfDataframeQuery.input.shape.sql.description).toMatch(/WITH/);
    expect(imfDataframeQuery.input.shape.sql.description).not.toMatch(
      /[Mm]ust start with SELECT\./,
    );

    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
    const ctx = createMockContext({ tenantId: 'test', errors: imfDataframeQuery.errors });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: 'DROP TABLE t',
    });
    const err = await captureMcpError(() => imfDataframeQuery.handler(input, ctx));
    expect(err.message).toMatch(/WITH/);
  });

  // -------------------------------------------------------------------------
  // Read-only gate denials share the missing_table problem: no usable hint.
  // -------------------------------------------------------------------------

  it('translates read-only gate denials into the declared sql_not_permitted reason', async () => {
    for (const reason of [
      'denied_function',
      'denied_function_in_plan',
      'plan_operator_not_allowed',
      'system_catalog_access',
      'sql_read_only',
    ]) {
      mockCanvasQuery({
        reject: new McpError(
          JsonRpcErrorCode.ValidationError,
          'Canvas query references a system catalog: information_schema.',
          { reason },
        ),
      });
      const input = imfDataframeQuery.input.parse({
        canvas_id: 'canvas-abc',
        sql: 'SELECT * FROM information_schema.tables',
      });

      const call = await runToolContract(imfDataframeQuery, input, {
        context: { tenantId: 'test' },
      });
      expect(contractError(call)).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'sql_not_permitted',
          recovery: { hint: expect.stringContaining('imf_dataframe_describe') },
        },
      });
    }
  });

  // -------------------------------------------------------------------------
  // #68: file reads and execution failures arrive under declared reasons
  // -------------------------------------------------------------------------

  it('#68 maps sql_read_only onto sql_not_permitted and keeps the gate message', async () => {
    const message = 'Canvas SQL rejected: "x.csv" names a file, not a staged table.';
    mockCanvasQuery({
      reject: new McpError(JsonRpcErrorCode.ValidationError, message, { reason: 'sql_read_only' }),
    });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: "SELECT * FROM 'x.csv'",
    });

    const err = contractError(
      await runToolContract(imfDataframeQuery, input, { context: { tenantId: 'test' } }),
    );

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data?.reason).toBe('sql_not_permitted');
    expect(err.data?.canvasId).toBe('canvas-abc');
    expect(err.message).toBe(message);
  });

  it('#68 maps sql_execution_error onto the declared reason with this tool’s recovery', async () => {
    const message =
      "Canvas query failed: Conversion Error: Could not convert string 'USA.CPI.CP01.IX.M' to INT32 when casting from source column series_key";
    mockCanvasQuery({
      reject: new McpError(JsonRpcErrorCode.ValidationError, message, {
        reason: 'sql_execution_error',
      }),
    });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: 'SELECT CAST(series_key AS INTEGER) FROM spilled_abc123',
    });

    const err = contractError(
      await runToolContract(imfDataframeQuery, input, { context: { tenantId: 'test' } }),
    );

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data?.reason).toBe('sql_execution_error');
    expect(err.data?.canvasId).toBe('canvas-abc');
    expect(err.data?.recovery).toMatchObject({ hint: expect.stringContaining('TRY_CAST') });
    expect(err.message).toBe(message);
  });

  it('#68 declares sql_execution_error and names file reads under sql_not_permitted', () => {
    const execution = imfDataframeQuery.errors?.find((e) => e.reason === 'sql_execution_error');
    expect(execution).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      severity: 'warning',
      when: 'sql prepares but fails while it runs, such as a failed cast or an arithmetic overflow',
      recovery:
        'Use TRY_CAST for a conversion that can fail, cast to a wider type such as HUGEINT or DOUBLE before arithmetic that can overflow, or filter out the rows the message names.',
    });
    const notPermitted = imfDataframeQuery.errors?.find((e) => e.reason === 'sql_not_permitted');
    expect(notPermitted?.when).toContain('or names a file instead of a staged table');
  });

  it('declares a query memory failure and tells the caller how to narrow the SQL', async () => {
    mockCanvasQuery({
      reject: new McpError(JsonRpcErrorCode.DatabaseError, 'Out of Memory Error', {
        reason: 'query_out_of_memory',
      }),
    });
    const call = await runToolContract(imfDataframeQuery, {
      canvas_id: 'canvas-abc',
      sql: 'SELECT * FROM spilled_cpi',
    });
    expect(contractError(call)).toMatchObject({
      code: JsonRpcErrorCode.DatabaseError,
      data: {
        reason: 'query_out_of_memory',
        canvasId: 'canvas-abc',
        recovery: { hint: expect.stringContaining('WHERE') },
      },
    });
    expect(JSON.stringify(call.content)).toContain('WHERE');
  });

  it('rethrows an unmapped canvas error untouched rather than mislabeling it', async () => {
    mockCanvasQuery({
      reject: new McpError(
        JsonRpcErrorCode.DatabaseError,
        'EXPLAIN returned an unexpected shape.',
        {
          reason: 'something_new',
        },
      ),
    });
    const ctx = createMockContext({ tenantId: 'test', errors: imfDataframeQuery.errors });
    const input = imfDataframeQuery.input.parse({
      canvas_id: 'canvas-abc',
      sql: 'SELECT 1',
    });

    await expect(imfDataframeQuery.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.DatabaseError,
      data: { reason: 'something_new' },
    });
  });
});

/**
 * The same tool over a real DuckDB-backed canvas, so the value shapes DuckDB's
 * row reader hands the tool and the reasons its error classifier sets are the
 * engine's own, not a stub's.
 */
describe('imfDataframeQuery over a DuckDB canvas', () => {
  let canvas: DataCanvas;
  let exportRoot: string;
  let canvasId: string;
  const table = 'spilled_cpi';

  beforeAll(async () => {
    exportRoot = await mkdtemp(join(tmpdir(), 'imf-dataframe-query-test-'));
    const provider = new DuckdbProvider({
      defaultRowLimit: 2,
      exportRootPath: exportRoot,
      memoryLimitMb: 256,
      schemaSniffRows: 100,
    });
    canvas = new DataCanvas(provider, new CanvasRegistry(provider));
    const instance = await canvas.acquire(undefined, createMockContext({ tenantId: 'test' }));
    canvasId = instance.canvasId;
    await instance.registerTable(table, [
      { series_key: 'USA.CPI.CP01.IX.M', time_period: '2024-01', value: 101.5 },
      { series_key: 'USA.CPI.CP01.IX.M', time_period: '2024-02', value: 102.1 },
    ]);
  });

  afterAll(async () => {
    await canvas.shutdown(createMockContext({ tenantId: 'test' }));
    await rm(exportRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    (getCanvas as ReturnType<typeof vi.fn>).mockReturnValue(canvas);
  });

  const run = (sql: string) =>
    runToolContract(
      imfDataframeQuery,
      imfDataframeQuery.input.parse({ canvas_id: canvasId, sql }),
      {
        context: { tenantId: 'test' },
      },
    );

  const textOf = (call: Awaited<ReturnType<typeof run>>) =>
    (call.content as Array<{ type: string; text: string }>)[0]!.text;

  it('keeps repeated names when DuckDB gives each value a distinct key', async () => {
    const repeated = await run('SELECT 1 AS x, 2 AS x');
    const named = await run('SELECT 1 AS x, 2 AS "x:1"');
    for (const call of [repeated, named]) {
      expect(call.structuredContent).toMatchObject({ rows: [{ x: 1, 'x:1': 2 }] });
      expect(parseFormattedResult(textOf(call))).toMatchObject({ rows: [{ x: 1, 'x:1': 2 }] });
    }
    const empty = await run('SELECT 1 AS x, 2 AS x, 3 AS "x:1" WHERE false');
    expect(empty.structuredContent).toEqual({ rows: [], row_count: 0, truncated: false });
  });

  it('reports a column collision when an explicit alias overwrites a generated key', async () => {
    const call = await run('SELECT 1 AS x, 2 AS x, 3 AS "x:1"');
    expect(contractError(call).data).toMatchObject({
      reason: 'invalid_sql',
      canvasId,
      recovery: { hint: expect.stringContaining('distinct aliases') },
    });
    expect(textOf(call)).toContain('distinct aliases');
  });

  it('preserves the DuckDB cast guidance on both error surfaces', async () => {
    const call = await run(`SELECT sum(series_key) FROM ${table}`);
    expect(contractError(call)).toMatchObject({
      data: {
        reason: 'invalid_sql',
        canvasId,
        recovery: { hint: expect.stringContaining('TRY_CAST(column AS DOUBLE)') },
      },
    });
    expect(textOf(call)).toContain('TRY_CAST(column AS DOUBLE)');
  });

  it('#77 returns a wide SQL row whole and preserves nested values and newlines', async () => {
    const call = await run(
      `SELECT repeat('x', 120000) AS payload, {'levels': [[1, 2], [3]], 'label': 'a' || chr(10) || 'b'} AS nested FROM ${table} LIMIT 1`,
    );
    const result = {
      rows: [{ payload: 'x'.repeat(120_000), nested: { levels: [[1, 2], [3]], label: 'a\nb' } }],
      row_count: 1,
      truncated: false,
    };
    expect(call.structuredContent).toEqual(result);
    expect(parseFormattedResult(textOf(call))).toEqual(result);
  });

  it('#77 preserves the SQL page even when the selected rows exceed the old response budget', async () => {
    const call = await run(
      `SELECT repeat('x', 40000) AS payload, time_period FROM ${table} ORDER BY time_period LIMIT 2`,
    );
    expect(call.structuredContent).toMatchObject({ row_count: 2, truncated: false });
    expect(textOf(call)).toContain(`| ${'x'.repeat(40_000)} | 2024-01 |`);
    expect(textOf(call)).toContain(`| ${'x'.repeat(40_000)} | 2024-02 |`);
  });

  it('preserves column names, strings, STRUCT, LIST, MAP, and nested BIGINT values', async () => {
    const call = await run(
      `SELECT 'a|b' AS "c|d", 'x' || chr(10) || 'y' AS newline, {'items': [9223372036854775807::BIGINT]} AS nested, MAP {'k': 1} AS mapping FROM ${table} LIMIT 1`,
    );
    expect(call.structuredContent).toEqual({
      rows: [
        {
          'c|d': 'a|b',
          newline: 'x\ny',
          nested: { items: ['9223372036854775807'] },
          mapping: [{ key: 'k', value: 1 }],
        },
      ],
      row_count: 1,
      truncated: false,
    });
    expect(parseFormattedResult(textOf(call))).toEqual(call.structuredContent);
  });

  it('preserves backtick runs and a wide projection', async () => {
    const columns = Array.from({ length: 1_600 }, (_, index) => `'|' AS c${index}`);
    const call = await run(
      `SELECT ${columns.join(', ')}, repeat(chr(96), 12500) AS ticks FROM ${table} LIMIT 1`,
    );
    const result = imfDataframeQuery.output.parse(call.structuredContent);
    expect(Object.keys(result.rows[0]!).length).toBe(1_601);
    expect(result.rows[0]?.c1599).toBe('|');
    expect(result.rows[0]?.ticks).toBe(String.fromCharCode(96).repeat(12_500));
    expect(parseFormattedResult(textOf(call))).toEqual(result);
  });

  it('flags only an actual provider cut, and deterministic paging reaches the remainder', async () => {
    const source = `SELECT a.time_period AS a, b.time_period AS b FROM ${table} a CROSS JOIN ${table} b ORDER BY a, b`;
    const [capped, exact, next, exhausted] = await Promise.all([
      run(source),
      run(`${source} LIMIT 2`),
      run(`${source} LIMIT 2 OFFSET 2`),
      run(`${source} LIMIT 2 OFFSET 4`),
    ]);
    expect(capped.structuredContent).toMatchObject({ row_count: 2, truncated: true });
    expect(exact.structuredContent).toMatchObject({ row_count: 2, truncated: false });
    expect(next.structuredContent).toEqual({
      rows: [
        { a: '2024-02', b: '2024-01' },
        { a: '2024-02', b: '2024-02' },
      ],
      row_count: 2,
      truncated: false,
    });
    expect(exhausted.structuredContent).toEqual({ rows: [], row_count: 0, truncated: false });
    expect(textOf(capped)).toContain('**Truncated**');
    expect(textOf(exact)).not.toContain('**Truncated**');
    expect(textOf(next)).toContain('| 2024-02 | 2024-02 |');
    expect(textOf(exhausted)).toBe('**0 rows**');
  });

  it.each([
    ["SELECT * FROM 'x.csv'", 'x.csv'],
    [`SELECT a.* FROM ${table} a JOIN 'y.parquet' b ON 1=1`, 'y.parquet'],
  ])('#68 refuses a file read as sql_not_permitted: %s', async (sql, file) => {
    const err = contractError(await run(sql));

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data?.reason).toBe('sql_not_permitted');
    expect(err.message).toBe(`Canvas SQL rejected: "${file}" names a file, not a staged table.`);
  });

  it.each([
    `SELECT value AS duckdb_tables FROM ${table}`,
    `SELECT value AS "Pg_Class" FROM ${table}`,
    `WITH sqlite_schema AS (SELECT * FROM ${table}) SELECT count(*) AS n FROM sqlite_schema`,
    `SELECT pg_tables.value FROM ${table} AS pg_tables`,
    'SELECT pg_proc.n FROM (SELECT 1 AS n) pg_proc',
  ])(
    'refuses a name spelled like a DuckDB metadata view, with a recovery that says to rename it: %s',
    async (sql) => {
      const err = contractError(await run(sql));

      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data?.reason).toBe('sql_not_permitted');
      expect(err.data?.recovery).toMatchObject({ hint: expect.stringContaining('rename it') });
    },
  );

  it('answers an alias that only starts like a DuckDB metadata view', async () => {
    const call = await run(`SELECT value AS duckdb_tables_x FROM ${table} ORDER BY time_period`);

    expect(imfDataframeQuery.output.parse(call.structuredContent).rows).toEqual([
      { duckdb_tables_x: 101.5 },
      { duckdb_tables_x: 102.1 },
    ]);
  });

  it.each([
    `SELECT CAST(series_key AS INTEGER) FROM ${table}`,
    `SELECT 9223372036854775807::BIGINT + 1::BIGINT FROM ${table}`,
  ])('#68 reports a data failure as sql_execution_error: %s', async (sql) => {
    const err = contractError(await run(sql));

    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data?.reason).toBe('sql_execution_error');
    expect(err.data?.recovery).toMatchObject({ hint: expect.stringContaining('TRY_CAST') });
    // Raised through this tool's contract, which names the canvas — not passed through.
    expect(err.data?.canvasId).toBe(canvasId);
  });
});
