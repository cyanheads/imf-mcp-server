/**
 * @fileoverview IMF active lending commitments or an individual member's history.
 * @module mcp-server/tools/definitions/imf-get-lending-arrangements.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { blankAsUnset } from '@/mcp-server/optional-input.js';
import { arrangement } from '@/services/imf-finance/arrangement.js';
import { getLendingReport } from '@/services/imf-finance/imf-finance-service.js';
import { members } from '@/services/imf-finance/members.js';

type Entry = z.infer<typeof arrangement>;

/** The last two columns have different meanings by report and row level. */
function describeEntry(row: Entry | NonNullable<Entry['supplements']>[number]): string {
  const balance =
    'amount_drawn_sdr' in row
      ? `drawn ${row.amount_drawn_sdr}`
      : `undrawn ${row.undrawn_balance_sdr}`;
  const credit =
    'account' in row
      ? `member credit outstanding under ${row.account} ${row.member_credit_outstanding_sdr}`
      : `outstanding ${row.amount_outstanding_sdr}`;
  return `${escapeMarkdownInline(row.facility)} (${row.arrangement_date} to ${row.expiration_date}), agreed ${row.amount_agreed_sdr}, ${balance}, ${credit}`;
}

/** Active commitments and member histories come from IMF Finance's monthly reports. */
export const imfGetLendingArrangements = tool('imf_get_lending_arrangements', {
  description:
    'List all active IMF lending commitments with undrawn balances, or give a country for its full history with amounts drawn and outstanding. Amounts are in SDRs. For outstanding credit time series use imf_query_dataset with FA.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    country: blankAsUnset(
      z
        .string()
        .trim()
        .regex(/^[A-Za-z]{3}$/)
        .toUpperCase()
        .optional(),
    ).describe(
      'Three-letter IMF member code such as ARG, COD or KOR (KOS or XKX for Kosovo). Omit for active commitments across members.',
    ),
    as_of: blankAsUnset(
      z
        .string()
        .trim()
        .pipe(z.iso.date())
        .refine((value) => !value.startsWith('0000-'))
        .optional(),
    ).describe(
      'YYYY-MM-DD. Uses the last available month-end on or before this date. Defaults to the latest month-end.',
    ),
  }),
  output: z.object({
    mode: z.enum(['active', 'history']).describe('All active commitments or one member’s history.'),
    country: z.string().optional().describe('Requested three-letter member code for history.'),
    as_of: z.iso.date().describe('Month-end printed by the IMF.'),
    count: z.int().describe('Number of arrangements, excluding nested supplements.'),
    arrangements: z
      .array(arrangement)
      .describe('Commitments in report order, including any supplements under the parent.'),
    source: z.string().describe('Report attribution.'),
    source_url: z.string().describe('IMF report download URL.'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('Date adjustment, balance scope or confirmed absence of lending history.'),
  },
  errors: [
    {
      reason: 'unknown_member',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The country is not an IMF Finance member code.',
      recovery:
        'Use a three-letter IMF member code such as ARG, or omit country for active commitments.',
    },
    {
      reason: 'invalid_lending_report',
      code: JsonRpcErrorCode.SerializationError,
      when: 'The response is incomplete or does not match the selected report.',
      recovery: 'Check the report directly on the IMF Financial Data site.',
      thrownBy: 'service',
      retryable: false,
    },
    {
      reason: 'report_rejected',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'IMF Finance denied the request or redirected to its selector.',
      recovery: 'Check the selected date on the IMF Financial Data site or omit as_of.',
      thrownBy: 'service',
      retryable: false,
    },
    {
      reason: 'report_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'IMF Finance was unavailable or timed out.',
      recovery: 'Retry the same report in a few minutes.',
      thrownBy: 'service',
      retryable: true,
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'IMF Finance rate limited the report request.',
      recovery: 'Wait for retryAfter seconds when supplied, then try again.',
      thrownBy: 'service',
      retryable: true,
    },
  ],
  async handler({ country, as_of }, ctx) {
    const member = country ? members.get(country === 'XKX' ? 'KOS' : country) : undefined;
    if (country && !member)
      throw ctx.fail('unknown_member', `IMF Finance does not list ${country}.`);
    const report = await getLendingReport(ctx, as_of, member);
    const notices: string[] = [];
    if (as_of && as_of !== report.as_of)
      notices.push(`For ${as_of}, the IMF report covers ${report.as_of}.`);
    if (!member)
      notices.push(
        'Member credit outstanding is a total for the member and account. Do not sum it across commitments for that member and account.',
      );
    else if (report.arrangements.length === 0)
      notices.push(
        `IMF Finance found no lending commitments for ${member.name} as of ${report.as_of}.`,
      );
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return {
      ...report,
      mode: member ? ('history' as const) : ('active' as const),
      ...(country && { country }),
      count: report.arrangements.length,
      source: 'International Monetary Fund (IMF), Financial Data',
    };
  },
  format(result) {
    const lines = [
      `**IMF lending (${result.mode}${result.country ? `, ${result.country}` : ''}) as of ${result.as_of}** — ${result.count} arrangements. Amounts in SDRs.`,
      markdownLink(result.source, result.source_url),
      '',
    ];
    for (const row of result.arrangements) {
      lines.push(`- ${escapeMarkdownInline(row.member)} — ${describeEntry(row)}`);
      for (const supplement of row.supplements ?? [])
        lines.push(`  - of which ${describeEntry(supplement)}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
