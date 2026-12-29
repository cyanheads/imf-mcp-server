/**
 * @fileoverview Tool: imf_dataframe_query — run read-only SQL SELECT against a DataCanvas table.
 * @module mcp-server/tools/definitions/imf-dataframe-query.tool
 */

import { disabledTool, tool, z } from '@cyanheads/mcp-ts-core';
import { CanvasIdSchema } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { isCanvasConfigured } from '@/config/server-config.js';
import { tableCell } from '@/mcp-server/markdown-table.js';
import { getCanvas } from '@/services/canvas/canvas-accessor.js';

/**
 * Cheap pre-canvas shape check: SELECT or WITH only, narrower than the framework
 * gate, which classifies a statement from DuckDB's parse of it and also admits
 * FROM-first, VALUES, SHOW, DESCRIBE, and parenthesized reads. It exists so
 * `invalid_sql` stays reachable when the canvas is disabled (#2) — the
 * authoritative statement-type check lives in the framework, where DuckDB types
 * `WITH … SELECT` as SELECT and `WITH … INSERT` as INSERT.
 */
const SELECT_SHAPED = /^\s*(?:SELECT|WITH)\b/i;

type DataframeQueryResult = {
  rows: Array<Record<string, unknown>>;
  row_count: number;
  truncated: boolean;
};

const TRUNCATION_NOTE =
  '\n\n_**Truncated** — capped by the canvas row limit. Page the remainder with a stable ORDER BY plus LIMIT/OFFSET, or narrow the query._';

function formatDataframeQueryResult(result: DataframeQueryResult) {
  const header = `**${result.row_count} row${result.row_count === 1 ? '' : 's'}**`;
  const note = result.truncated ? TRUNCATION_NOTE : '';
  const firstRow = result.rows[0];
  if (!firstRow) return [{ type: 'text' as const, text: header + note }];

  const columns = Object.keys(firstRow);
  const plainValue = (value: unknown) =>
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    (typeof value === 'string' &&
      /^[\p{L}\p{N} +.,%()/:-]+$/u.test(value) &&
      value.trim() === value);
  const isTable =
    columns.every((column) => /^[\w ]+$/.test(column) && column.trim() === column) &&
    result.rows.every(
      (row) =>
        Object.keys(row).length === columns.length &&
        columns.every((column) => Object.hasOwn(row, column) && plainValue(row[column])),
    );
  if (isTable) {
    const lines = [
      `${header}\n`,
      `| ${columns.map(tableCell).join(' | ')} |`,
      `| ${columns.map(() => ':---').join(' | ')} |`,
      ...result.rows.map(
        (row) =>
          `| ${columns.map((column) => tableCell(row[column] === null ? null : String(row[column]))).join(' | ')} |`,
      ),
    ];
    return [{ type: 'text' as const, text: lines.join('\n') + note }];
  }

  // SQL can emit syntax, multiline strings, and nested values a table cannot carry.
  const json = JSON.stringify(result, null, 2);
  return [{ type: 'text' as const, text: `${header}\n\n\`\`\`json\n${json}\n\`\`\`${note}` }];
}

type ContractReason =
  | 'canvas_not_found'
  | 'missing_table'
  | 'invalid_sql'
  | 'sql_not_permitted'
  | 'query_out_of_memory'
  | 'sql_execution_error';

/**
 * The registry, provider, and SQL gate share the tool's recovery for each
 * class of error. Unlisted reasons pass through unchanged.
 * `sql_parse_error` is not listed: SELECT-shaped
 * SQL that fails to parse surfaces as the gate's `invalid_sql` prepare failure.
 */
const CANVAS_REASON_MAP: Record<string, ContractReason> = {
  canvas_not_found: 'canvas_not_found',
  missing_table: 'missing_table',
  query_out_of_memory: 'query_out_of_memory',
  // Statement shape and prepare failures — the same class the local check catches.
  invalid_sql: 'invalid_sql',
  non_select_statement: 'invalid_sql',
  multi_statement: 'invalid_sql',
  // Read-only gate denials: syntactically fine, but the operation is refused.
  denied_function: 'sql_not_permitted',
  denied_function_in_plan: 'sql_not_permitted',
  plan_operator_not_allowed: 'sql_not_permitted',
  system_catalog_access: 'sql_not_permitted',
  // A statement naming a file, refused by the gate whether or not the file exists.
  sql_read_only: 'sql_not_permitted',
  // Prepared cleanly, then failed on the staged data (a cast, an overflow).
  sql_execution_error: 'sql_execution_error',
};

const imfDataframeQueryDefinition = tool('imf_dataframe_query', {
  description:
    'Run a read-only SQL SELECT against a DataCanvas table staged by imf_query_dataset. ' +
    'Supports multi-country comparisons, time-series aggregation, and cross-indicator joins. ' +
    'Requires imf_dataframe_describe first to discover table and column names. ' +
    'One SELECT statement per call; a leading WITH … SELECT (CTE) is accepted. DML and DDL are rejected.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  input: z.object({
    canvas_id: CanvasIdSchema.describe(
      'Canvas ID returned by imf_query_dataset whenever staged=true. Call imf_dataframe_describe with it before writing SQL.',
    ),
    sql: z
      .string()
      .describe(
        'Read-only SQL SELECT statement — exactly one statement, starting with SELECT or with a WITH … SELECT common table expression. ' +
          'Reference tables by the names returned by imf_dataframe_describe. ' +
          "Example: SELECT time_period, value FROM spilled_abc123 WHERE time_period >= '2010' ORDER BY time_period.",
      ),
  }),
  output: z.object({
    rows: z
      .array(
        z
          .record(z.string(), z.unknown())
          .describe(
            'A result row — keys are the selected column names; values are the JSON form of each DuckDB type: number, string (BIGINT, DECIMAL, and dates included), boolean, null, or an object/array for STRUCT, LIST, and MAP.',
          ),
      )
      .describe(
        'Every row returned by DataCanvas after its row limit (default 10,000) is applied.',
      ),
    row_count: z
      .number()
      .describe(
        'Number of materialized rows returned in rows. Always equals rows.length and never claims a pre-cap total.',
      ),
    truncated: z
      .boolean()
      .describe(
        'True when DataCanvas omitted rows beyond its row limit. ' +
          'Page the remainder with a stable ORDER BY plus LIMIT/OFFSET, or narrow the query with WHERE or aggregation.',
      ),
  }),

  errors: [
    {
      reason: 'canvas_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'canvas_id does not match any registered DataCanvas session (expired, wrong session, or canvas disabled)',
      severity: 'warning',
      recovery: 'Re-run imf_query_dataset to obtain a fresh canvas_id.',
    },
    {
      reason: 'missing_table',
      code: JsonRpcErrorCode.NotFound,
      when: 'The canvas exists but sql references a table that is not staged on it — the table expired, was dropped, or the name is wrong',
      severity: 'warning',
      recovery:
        'Call imf_dataframe_describe with this canvas_id to list the tables currently staged, or re-run imf_query_dataset to stage the source data again.',
    },
    {
      reason: 'invalid_sql',
      code: JsonRpcErrorCode.ValidationError,
      when: 'sql is not a single SELECT statement (a leading WITH … SELECT counts as one), fails to prepare due to an unknown column, unknown function or syntax error, or returns rows with colliding column names',
      severity: 'warning',
      recovery:
        'Send exactly one SELECT (or WITH … SELECT) statement and check every column and table name against imf_dataframe_describe.',
    },
    {
      reason: 'sql_not_permitted',
      code: JsonRpcErrorCode.ValidationError,
      when: 'sql parses as a SELECT but the read-only gate refuses it — it calls an external-data or PRAGMA table function, reads or names a system catalog (a column alias, CTE name, or table alias spelled like a DuckDB metadata view counts), plans an operator outside the read-only allowlist, or names a file instead of a staged table',
      severity: 'warning',
      recovery:
        'Query only the tables listed by imf_dataframe_describe using plain SELECT features; file-reading functions and catalog introspection are not available here. A column alias, CTE name, or table alias spelled like a DuckDB metadata view (duckdb_tables, pg_class) is refused the same way: rename it.',
    },
    {
      reason: 'query_out_of_memory',
      code: JsonRpcErrorCode.DatabaseError,
      when: 'DuckDB ran out of memory while preparing or running the query',
      severity: 'warning',
      recovery:
        'Filter rows with WHERE before joining or sorting and select fewer columns. The staged tables remain available on this canvas.',
    },
    {
      reason: 'sql_execution_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'sql prepares but fails while it runs, such as a failed cast or an arithmetic overflow',
      severity: 'warning',
      recovery:
        'Use TRY_CAST for a conversion that can fail, cast to a wider type such as HUGEINT or DOUBLE before arithmetic that can overflow, or filter out the rows the message names.',
    },
  ],

  async handler(input, ctx) {
    // Validate SQL shape before canvas acquisition — invalid_sql is a client error
    // independent of whether the canvas is enabled (#2).
    if (!SELECT_SHAPED.test(input.sql)) {
      throw ctx.fail(
        'invalid_sql',
        'SQL must be a SELECT statement, optionally opening with a WITH … SELECT common table expression. DML and DDL are not permitted.',
      );
    }

    const canvas = getCanvas();
    if (!canvas) {
      throw ctx.fail(
        'canvas_not_found',
        'DataCanvas is not enabled. Set CANVAS_PROVIDER_TYPE=duckdb.',
      );
    }

    let instance: Awaited<ReturnType<typeof canvas.acquire>>;
    try {
      instance = await canvas.acquire(input.canvas_id, ctx);
    } catch {
      throw ctx.fail('canvas_not_found', `Canvas '${input.canvas_id}' not found or expired`, {
        canvasId: input.canvas_id,
      });
    }

    let result: Awaited<ReturnType<typeof instance.query>>;
    try {
      result = await instance.query(input.sql, {
        signal: ctx.signal,
        denySystemCatalogs: true,
      });
    } catch (err: unknown) {
      if (!(err instanceof McpError)) throw err;
      const reason = err.data?.reason;
      const mapped =
        typeof reason === 'string' && Object.hasOwn(CANVAS_REASON_MAP, reason)
          ? CANVAS_REASON_MAP[reason]
          : undefined;
      if (!mapped) throw err;

      if (mapped === 'missing_table') {
        const tableName = err.data?.tableName;
        throw ctx.fail(
          'missing_table',
          `Canvas table ${typeof tableName === 'string' ? `'${tableName}'` : 'referenced by the query'} is not staged on canvas '${input.canvas_id}'.`,
          {
            canvasId: input.canvas_id,
            ...(typeof tableName === 'string' ? { tableName } : {}),
          },
        );
      }

      // A binder hint can name the cast the expression needs. Keep its identity
      // so the framework can still replace a generic hint with this tool's own.
      throw ctx.fail(mapped, err.message, {
        canvasId: input.canvas_id,
        ...(reason === 'invalid_sql' && err.data?.recovery ? { recovery: err.data.recovery } : {}),
      });
    }

    // DuckDB can assign a repeated name the same suffix as an explicit alias.
    // The row object has already lost a value, but the column list retains both.
    if (result.rows.length > 0 && new Set(result.columns).size !== result.columns.length) {
      throw ctx.fail('invalid_sql', 'Two result columns share the same output name.', {
        canvasId: input.canvas_id,
        recovery: {
          hint: 'Give the selected columns distinct aliases with AS and run the query again.',
        },
      });
    }

    const response = {
      rows: result.rows,
      row_count: result.rows.length,
      truncated: result.truncated === true,
    };
    ctx.log.info('Canvas query executed', {
      canvasId: input.canvas_id,
      rowCount: response.row_count,
      truncated: response.truncated,
    });

    return response;
  },

  format: formatDataframeQueryResult,
});

/** Nothing is ever staged without a canvas, so the tool is listed only with one. */
export const imfDataframeQuery = isCanvasConfigured()
  ? imfDataframeQueryDefinition
  : disabledTool(imfDataframeQueryDefinition, {
      reason: 'DataCanvas is not configured in this deployment.',
      hint: 'CANVAS_PROVIDER_TYPE=duckdb',
    });
