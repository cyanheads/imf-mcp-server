/**
 * @fileoverview Dated IMF Financial Data reports, independent of the SDMX base URL.
 * @module services/imf-finance/imf-finance-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  rateLimited,
  serviceUnavailable,
} from '@cyanheads/mcp-ts-core/errors';
import { BoundedCache, fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { parseLendingReport } from './lending-report.js';
import type { Member } from './members.js';

const reports = new BoundedCache<ReturnType<typeof parseLendingReport>>({
  name: 'imf-finance',
  ttlMs: 86_400_000,
  maxBytes: 16 * 1024 * 1024,
});

/** Mid-month history requests can produce a spurious no-record page. */
function reportDate(asOf?: string): string {
  const today = new Date().toISOString().slice(0, 10);
  const date = new Date(asOf && asOf < today ? asOf : today);
  date.setUTCDate(date.getUTCDate() + 1);
  date.setUTCDate(0);
  return date.toISOString().slice(0, 10);
}

async function readReport(url: string, signal: AbortSignal, ctx: Context) {
  try {
    const response = await fetchWithTimeout(
      url,
      Math.min(getServerConfig().requestTimeoutMs, 45_000),
      ctx,
      {
        signal,
        redirect: 'manual',
        headers: { 'User-Agent': 'imf-mcp-server (+https://github.com/cyanheads/imf-mcp-server)' },
      },
    );
    return await response.text();
  } catch (cause) {
    signal.throwIfAborted();
    if (!(cause instanceof McpError) || cause.code === JsonRpcErrorCode.RequestCancelled)
      throw cause;
    const { status, retryAfter } = cause.data ?? {};
    const details = {
      ...(typeof status === 'number' && { status }),
      ...(typeof retryAfter === 'number' && { retryAfter }),
    };
    if (cause.code === JsonRpcErrorCode.RateLimited) {
      throw rateLimited(
        'IMF Finance rate limited the request.',
        { ...details, reason: 'rate_limited' },
        { cause },
      );
    }
    if (typeof status === 'number' && status >= 300 && status < 500 && status !== 408) {
      throw serviceUnavailable(
        `IMF Finance rejected or redirected the report request (HTTP ${status}).`,
        { ...details, reason: 'report_rejected', retryable: false },
        { cause },
      );
    }
    throw serviceUnavailable(
      'Could not retrieve the IMF Finance lending report.',
      { ...details, reason: 'report_unavailable' },
      { cause },
    );
  }
}

/** One GET per public report cache miss. A failed or cancelled read leaves no entry. */
export async function getLendingReport(ctx: Context, asOf?: string, member?: Member) {
  const date = reportDate(asOf);
  const query = member
    ? `extarr2.aspx?memberKey1=${member.key}&date1Key=${date}`
    : `extarr11.aspx?memberKey1=ZZZZ&date1key=${date}`;
  const url = `https://www.imf.org/external/np/fin/tad/${query}&tsvflag=Y`;
  const report = await reports.getOrLoad(
    url,
    async (signal) => parseLendingReport(await readReport(url, signal, ctx), date, member),
    { signal: ctx.signal },
  );
  return { ...report, source_url: url };
}
