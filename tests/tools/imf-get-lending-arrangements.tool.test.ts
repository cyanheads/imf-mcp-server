/**
 * @fileoverview Financial Data reports at the tool contract and HTTP boundary.
 * @module tests/tools/imf-get-lending-arrangements.tool.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { imfGetLendingArrangements as tool } from '@/mcp-server/tools/definitions/imf-get-lending-arrangements.tool.js';
import { members } from '@/services/imf-finance/members.js';

const active = `Active IMF Lending Commitments as of November 30, 2026
(In Thousands of SDRs)

General Resources Account (GRA)
Extended Arrangements (EFF)
Member\tDate of\tExpiration 4/\tTotal\tUndrawn\tIMF Credit
\tArrangement\t\tAmount Agreed\tBalance\tOutstanding Under GRA 5/
Argentina\tApril 11, 2025\tApril 10, 2029\t15,267,000\t3,815,000\t41,968,667
     Total\t\t\t15,267,000\t3,815,000\t

Poverty Reduction and Growth Trust (PRGT)
Extended Credit Facility (ECF) 2/
Member\tDate of\tExpiration 4/\tTotal\tUndrawn\tIMF Credit
\tArrangement\t\tAmount Agreed\tBalance\tOutstanding Under PRGFT 5/
Sao Tome & Principe\tDecember 19, 2024\tApril 18, 2029\t22,940\t12,897\t28,329
     Total\t\t\t22,940\t12,897\t

2/Formerly Poverty Reduction and Growth Facility (PRGF).`;

const supplement =
  '      of which Supplemental Reserve Facility\tJan 12, 2001\tJan 11, 2002\t6,086,660\t5,874,950\t0';
const history = `Argentina: History of Lending Commitments
as of November 30, 2026
(In thousands of SDRs)

Facility\tDate of\tExpiration\tAmount\tAmount\tAmount
\tArrangement\tDate 4/\tAgreed\tDrawn\tOutstanding

Standby Arrangement\tMar 10, 2000\tJan 23, 2003\t16,936,800\t9,756,310\t0
${supplement}
        Total\t\t\t16,936,800\t9,756,310\t0

4/The expiration date for outright disbursements`;

const empty = `<html>
<div class="h1Smallest">
  <a href="http://www.imf.org/external/country/CHE/index.htm">Switzerland</a>: History of Lending Commitments
  <br />
  <b>
  as of
    November 30, 2026
  </b>
  <br />
</div>
<table><tr><td>
 [ No record was found for the specified search criteria ]<br />
</td></tr></table>
<a href="exfin2.aspx?memberkey1=915&amp;date1key=2026-11-30">Switzerland Financial Position in the Fund</a>
</html>`;

const http = vi.fn<(url: string, options: RequestInit) => Promise<Response>>();
const as_of = '2026-12-15';

async function call(input: { country?: string; as_of?: string }, signal?: AbortSignal) {
  const result = await runToolContract(tool, input, signal ? { context: { signal } } : {});
  const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
  return { data: result.structuredContent, text };
}

describe('IMF lending reports', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-29T00:00:00Z'));
    vi.stubGlobal('fetch', http.mockReset());
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('uses one dated request, preserves account scope and caches a report for a day', async () => {
    http.mockImplementation(async () => new Response(active.replaceAll('\n', '\r\n')));
    const { data, text } = await call({ country: '  ', as_of: ' ' });
    const source_url =
      'https://www.imf.org/external/np/fin/tad/extarr11.aspx?memberKey1=ZZZZ&date1key=2026-11-30&tsvflag=Y';
    expect(http).toHaveBeenCalledWith(source_url, expect.objectContaining({ redirect: 'manual' }));
    expect(data).toMatchObject({
      source_url,
      mode: 'active',
      count: 2,
      as_of: '2026-11-30',
      arrangements: [
        {
          member: 'Argentina',
          facility: 'Extended Arrangements (EFF)',
          account: 'GRA',
          arrangement_date: '2025-04-11',
          expiration_date: '2029-04-10',
          amount_agreed_sdr: 15267000000,
          undrawn_balance_sdr: 3815000000,
          member_credit_outstanding_sdr: 41968667000,
        },
        {
          member: 'Sao Tome & Principe',
          account: 'PRGT',
          facility: 'Extended Credit Facility (ECF)',
          member_credit_outstanding_sdr: 28329000,
        },
      ],
      notice: expect.stringContaining('Do not sum'),
    });
    for (const value of [
      'Argentina',
      'active',
      'GRA',
      'PRGT',
      '2025-04-11',
      '2029-04-10',
      '15267000000',
      '3815000000',
      '41968667000',
      '28329000',
      'Do not sum',
      'International Monetary Fund',
      source_url,
    ])
      expect(text).toContain(value);
    vi.setSystemTime(new Date('2026-12-29T23:59:59Z'));
    const adjusted = await call({ as_of });
    expect(adjusted.text).toContain('2026-12-15');
    expect(adjusted.data).toMatchObject({ notice: expect.stringContaining('2026-11-30') });
    expect(http).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-12-30T00:00:00Z'));
    await call({ as_of });
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('preserves the full history supplement outside the count and the parent balance', async () => {
    http.mockResolvedValueOnce(new Response(history));
    const { data, text } = await call({ country: ' arg ', as_of: ' 2026-12-15 ' });
    expect(http.mock.calls[0]?.[0]).toContain('extarr2.aspx?memberKey1=30&date1Key=2026-11-30');
    expect(data).toMatchObject({
      mode: 'history',
      country: 'ARG',
      count: 1,
      arrangements: [
        {
          member: 'Argentina',
          arrangement_date: '2000-03-10',
          amount_drawn_sdr: 9756310000,
          amount_outstanding_sdr: 0,
          supplements: [
            {
              facility: 'Supplemental Reserve Facility',
              arrangement_date: '2001-01-12',
              expiration_date: '2002-01-11',
              amount_agreed_sdr: 6086660000,
              amount_drawn_sdr: 5874950000,
              amount_outstanding_sdr: 0,
            },
          ],
        },
      ],
    });
    for (const value of [
      'ARG',
      'history',
      'Argentina',
      '2000-03-10',
      '9756310000',
      'of which Supplemental Reserve Facility',
      '2001-01-12',
      '2002-01-11',
      '6086660000',
      '5874950000',
      'outstanding 0',
    ])
      expect(text).toContain(value);
  });

  it('nests active supplements and retains historical account labels', async () => {
    http.mockResolvedValueOnce(
      new Response(
        active
          .replace('November 30, 2026', 'February 29, 2024')
          .replace('PRGFT', 'SAF/ESAF')
          .replace('     Total', `${supplement}\n     Total`),
      ),
    );
    const { data, text } = await call({ as_of: '2024-03-01' });
    expect(http.mock.calls[0]?.[0]).toContain('date1key=2024-02-29');
    expect(data).toMatchObject({
      count: 2,
      arrangements: [
        { supplements: [{ undrawn_balance_sdr: 5874950000, amount_outstanding_sdr: 0 }] },
        { account: 'SAF/ESAF' },
      ],
    });
    expect(text).toContain('undrawn 5874950000');
    expect(text).toContain('SAF/ESAF');
  });

  it('only reports no records from the matching dated member page', async () => {
    for (const body of [
      empty.replace('Switzerland', 'Austria'),
      empty.replace('915', '916'),
      empty.replace('November', 'October'),
      empty.replace('No record', 'Access denied'),
      '<html>Member selector</html>',
    ]) {
      http.mockResolvedValueOnce(new Response(body));
      const error = await call({ country: 'CHE' });
      expect(error.data).toMatchObject({ error: { data: { reason: 'invalid_lending_report' } } });
      expect(error.text).toContain('IMF Financial Data site');
    }
    http.mockResolvedValueOnce(new Response(empty));
    const { data, text } = await call({ country: 'CHE' });
    expect(data).toMatchObject({
      country: 'CHE',
      as_of: '2026-11-30',
      arrangements: [],
      count: 0,
      notice: expect.stringContaining('Switzerland as of 2026-11-30'),
    });
    expect(text).toContain('Switzerland as of 2026-11-30');
  });

  it('keeps the requested month-end and converts fractional thousands exactly', async () => {
    http.mockResolvedValueOnce(
      new Response(
        history.replace('November 30, 2026', 'March 31, 2024').replace('9,756,310', '1,000.001'),
      ),
    );
    const { data, text } = await call({ country: 'ARG', as_of: '2024-03-31' });
    expect(http.mock.calls[0]?.[0]).toContain('date1Key=2024-03-31');
    expect(data).toMatchObject({
      as_of: '2024-03-31',
      arrangements: [{ amount_drawn_sdr: 1000001 }],
    });
    expect(text).toContain('drawn 1000001');
  });

  it('covers all selector options and routes the two Kosovo codes to one report', async () => {
    expect(members.size).toBe(191);
    expect(new Set(Array.from(members.values(), (member) => member.key)).size).toBe(191);
    for (const [code, key, name] of [
      ['COD', 197, 'Congo, Democratic Republic of'],
      ['KOR', 550, 'Korea'],
      ['STP', 827, 'Sao Tome & Principe'],
      ['KOS', 555, 'Kosovo'],
      ['XKX', 555, 'Kosovo'],
    ] as const) {
      if (code !== 'XKX')
        http.mockResolvedValueOnce(new Response(history.replace('Argentina', name)));
      const { data } = await call({ country: code, as_of: '2031-12-01' });
      expect(data).toMatchObject({
        country: code,
        source_url: expect.stringContaining(`memberKey1=${key}&date1Key=2026-11-30`),
        notice: expect.stringContaining('2031-12-01'),
      });
    }
    expect(http).toHaveBeenCalledTimes(4);
  });

  it.each([
    { country: 'AR' },
    { country: 'A31' },
    { as_of: '2026-02-29' },
    { as_of: '2026-2-1' },
    { as_of: '0000-01-01' },
  ])('rejects invalid input %j before fetching', async (input) => {
    expect((await call(input)).data).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(http).not.toHaveBeenCalled();
  });

  it('offers a recovery for an unknown three-letter code without asking IMF', async () => {
    const { data, text } = await call({ country: 'ZZZ' });
    expect(data).toMatchObject({ error: { data: { reason: 'unknown_member' } } });
    expect(text).toContain('omit country');
    expect(http).not.toHaveBeenCalled();
  });

  it.each([
    [302, 'report_rejected', 'omit as_of'],
    [403, 'report_rejected', 'omit as_of'],
    [429, 'rate_limited', 'retryAfter'],
    [503, 'report_unavailable', 'few minutes'],
  ] as const)(
    'maps HTTP %i without following redirects or caching the failure',
    async (status, reason, hint) => {
      http.mockResolvedValueOnce(
        new Response('private response', {
          status,
          headers: {
            'Retry-After': '60',
            Location: 'https://www.imf.org/external/np/fin/tad/extarr1.aspx',
          },
        }),
      );
      const { data, text } = await call({ country: 'PER' });
      expect(data).toMatchObject({
        error: {
          data: {
            reason,
            status,
            retryAfter: 60,
            recovery: { hint: expect.stringContaining(hint) },
          },
        },
      });
      expect(text).toContain(hint);
      expect(text).not.toContain('private response');
      expect(http).toHaveBeenCalledTimes(1);
    },
  );

  it('propagates caller cancellation to the outstanding report load', async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    http.mockImplementationOnce(async (_, options) => {
      const signal = options.signal;
      if (!signal) throw new Error('Expected an abortable request.');
      started.resolve(signal);
      return new Promise<Response>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason)),
      );
    });
    const pending = call({ country: 'BRA' }, controller.signal);
    const fetchSignal = await started.promise;
    controller.abort();
    expect((await pending).data).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(fetchSignal.aborted).toBe(true);
  });

  it.each([
    history.replace('Argentina', 'Korea'),
    history.replace('thousands', 'millions'),
    history.replace('Mar 10', 'Feb 30'),
    history.replace('16,936,800', '16,93,800'),
    history.replace('9,756,310', ''),
    history.replace('9,756,310', '1,234.5555'),
    history.replace('9,756,310', '9007199254740991'),
    history.replace('Standby Arrangement', 'of which Standby Arrangement'),
    history.slice(0, history.indexOf('Total')),
    active,
  ])('rejects an unidentified or incomplete table (%#)', async (body) => {
    http.mockResolvedValueOnce(new Response(body.replace('November 30', 'October 31')));
    const { data, text } = await call({ country: 'ARG', as_of: '2026-10-31' });
    expect(data).toMatchObject({ error: { data: { reason: 'invalid_lending_report' } } });
    expect(text).toContain('IMF Financial Data site');
  });
});
