/**
 * @fileoverview Decode the two IMF Finance TSV layouts and the member-only no-record page.
 * @module services/imf-finance/lending-report
 */

import { z } from '@cyanheads/mcp-ts-core';
import { serializationError } from '@cyanheads/mcp-ts-core/errors';
import type { arrangement } from './arrangement.js';
import type { Member } from './members.js';

type Arrangement = z.infer<typeof arrangement>;

function invalid(): never {
  throw serializationError(
    'IMF Finance did not return a complete, recognizable lending report for this selection.',
    {
      reason: 'invalid_lending_report',
    },
  );
}

const isoDate = z.iso.date();
const months =
  'January February March April May June July August September October November December'.split(
    ' ',
  );

function date(text: string): string {
  const match = /^([A-Za-z]{3,9}) (\d{1,2}), (\d{4})$/.exec(text);
  if (!match?.[2]) invalid();
  const month = months.findIndex((m) => m === match[1] || m.slice(0, 3) === match[1]) + 1;
  const iso = `${match[3]}-${String(month).padStart(2, '0')}-${match[2].padStart(2, '0')}`;
  if (!isoDate.safeParse(iso).success) invalid();
  return iso;
}

/** The report is in thousands of SDRs. A missing amount must never become zero. */
function sdr(text: string): number {
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,3})?$/.test(text)) invalid();
  const [whole, fraction = ''] = text.replaceAll(',', '').split('.');
  const value = Number(`${whole}${fraction.padEnd(3, '0')}`);
  if (!Number.isSafeInteger(value)) invalid();
  return value;
}

function noRecords(html: string, member: Member): string {
  const compact = html.replace(/\s+/g, ' ');
  const heading =
    /<div class="h1Smallest"> <a href="[^"]+">([^<]+)<\/a>: History of Lending Commitments <br \/> <b> as of ([^<]+) <\/b>/.exec(
      compact,
    );
  if (!heading?.[2] || heading[1]?.replaceAll('&amp;', '&') !== member.name) invalid();
  const asOf = date(heading[2]);
  const notice = '<td> [ No record was found for the specified search criteria ]<br /> </td>';
  const link = `href="exfin2.aspx?memberkey1=${member.key}&amp;date1key=${asOf}"`;
  if (!compact.includes(notice, heading.index) || !compact.includes(link, heading.index)) invalid();
  return asOf;
}

const accountTitles = new Set([
  'General Resources Account (GRA)',
  'Poverty Reduction and Growth Trust (PRGT)',
  'Resilience and Sustainability Trust (RST)',
]);

/** Parse one section at a time. Totals close sections but are never commitments. */
function readTables(lines: string[], member?: Member): Arrangement[] {
  const rows: Arrangement[] = [];
  let i = 0;
  while (i < lines.length) {
    const title = lines[i++]?.trimEnd();
    if (!title) invalid();
    if (!member && accountTitles.has(title)) continue;
    if (/^\d+\//.test(title)) {
      if (title.includes('\t')) invalid();
      continue;
    }
    let account: string | undefined;
    if (member) {
      if (
        rows.length ||
        title !== 'Facility\tDate of\tExpiration\tAmount\tAmount\tAmount' ||
        lines[i++] !== '\tArrangement\tDate 4/\tAgreed\tDrawn\tOutstanding'
      )
        invalid();
    } else {
      if (
        title.includes('\t') ||
        lines[i++] !== 'Member\tDate of\tExpiration 4/\tTotal\tUndrawn\tIMF Credit'
      )
        invalid();
      /**
       * The IMF prints PRGFT below the PRGT heading. Earlier reports
       * identify a combined SAF/ESAF or SAF/PRGF balance here.
       */
      account = /^\tArrangement\t\tAmount Agreed\tBalance\tOutstanding Under ([A-Z/]+) 5\/$/.exec(
        lines[i++] ?? '',
      )?.[1];
      if (!account) invalid();
      if (account === 'PRGFT') account = 'PRGT';
    }

    let parent: Arrangement | undefined;
    for (;;) {
      const cells = lines[i++]?.split('\t').map((cell) => cell.trim());
      if (cells?.length !== 6 || !cells[0]) invalid();
      const name = cells[0];
      if (name === 'Total') {
        if (!parent || cells[1] || cells[2]) invalid();
        break;
      }
      const [, start, end, agreed, drawnOrUndrawn, credit] = cells;
      if (!start || !end || !agreed || !drawnOrUndrawn || !credit || name === 'of which') invalid();
      const supplement = name.startsWith('of which ');
      const terms = {
        facility: supplement
          ? name.slice('of which '.length)
          : member
            ? name
            : title.replace(/ \d+\/$/, ''),
        arrangement_date: date(start),
        expiration_date: date(end),
        amount_agreed_sdr: sdr(agreed),
      };
      const balance = sdr(drawnOrUndrawn);
      const outstanding = sdr(credit);
      if (supplement) {
        if (!parent) invalid();
        if ('account' in parent) {
          parent.supplements ??= [];
          parent.supplements.push({
            ...terms,
            undrawn_balance_sdr: balance,
            amount_outstanding_sdr: outstanding,
          });
        } else {
          parent.supplements ??= [];
          parent.supplements.push({
            ...terms,
            amount_drawn_sdr: balance,
            amount_outstanding_sdr: outstanding,
          });
        }
      } else {
        parent = member
          ? {
              ...terms,
              member: member.name,
              amount_drawn_sdr: balance,
              amount_outstanding_sdr: outstanding,
            }
          : {
              ...terms,
              member: name,
              account: account ?? invalid(),
              undrawn_balance_sdr: balance,
              member_credit_outstanding_sdr: outstanding,
            };
        rows.push(parent);
      }
    }
  }
  if (!rows.length) invalid();
  return rows;
}

/** A selector, a truncated table, or a report for another member is never an empty history. */
export function parseLendingReport(text: string, requestedDate: string, member?: Member) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  let arrangements: Arrangement[];
  let asOf: string;
  if (member && text.trimStart().startsWith('<')) {
    asOf = noRecords(text, member);
    arrangements = [];
  } else {
    if (member && lines.shift() !== `${member.name}: History of Lending Commitments`) invalid();
    const prefix = member ? 'as of ' : 'Active IMF Lending Commitments as of ';
    const heading = lines.shift();
    if (!heading?.startsWith(prefix) || lines.shift()?.toLowerCase() !== '(in thousands of sdrs)')
      invalid();
    asOf = date(heading.slice(prefix.length));
    arrangements = readTables(lines, member);
  }
  if (asOf > requestedDate || new Date(Date.parse(asOf) + 86_400_000).getUTCDate() !== 1) invalid();
  return { as_of: asOf, arrangements };
}
