/**
 * @fileoverview The requested series of a `+` key that returned no observation:
 * one page in key order, the history check for that page and its text table.
 * @module mcp-server/missing-series
 */

import { tableCell } from '@/mcp-server/markdown-table.js';
import { periodSpan } from '@/services/imf-sdmx/time-period.js';
import type { Observation } from '@/services/imf-sdmx/types.js';

/** Entries one page lists when the caller names no limit. */
export const DEFAULT_MISSING_SERIES_LIMIT = 20;

/** Most entries one page lists, about 550 KB of `structuredContent` on `WEO` keys when each carries a range (2026-12-15). */
export const MAX_MISSING_SERIES_LIMIT = 5_000;

/** A requested series that returned no observation. History may be unavailable. */
export interface MissingSeries {
  /** Present with `no_data_in_range`: the window the series' own observations span. */
  available_range?: { first: string; last: string };
  reason: 'no_data' | 'no_data_in_range' | 'not_checked';
  series_key: string;
}

/** One page of the missing series. */
export interface MissingSeriesPage {
  /** Missing series in all, on this page or not. Rounded above 2^53. */
  count: number;
  /** Empty when the offset is past the end. */
  listed: MissingSeries[];
  /** Offset of the next page, present while entries remain after this one. */
  nextOffset?: number;
}

/**
 * Earliest and latest period labels present in an observation set, ordered by
 * the dates they name rather than by string. Reported when a period filter
 * empties an otherwise non-empty response, so the caller can see the window the
 * data actually occupies.
 */
export function observedRange(observations: readonly Observation[]): {
  first: string;
  last: string;
} {
  let first: string | undefined;
  let last: string | undefined;
  let earliest = Number.POSITIVE_INFINITY;
  let latest = Number.NEGATIVE_INFINITY;

  for (const obs of observations) {
    const span = periodSpan(obs.time_period);
    if (!span) continue;
    if (span.lo < earliest) {
      earliest = span.lo;
      first = obs.time_period;
    }
    if (span.hi > latest) {
      latest = span.hi;
      last = obs.time_period;
    }
  }

  // No label parsed — fall back to the service's period-span ordering.
  return {
    first: first ?? observations[0]?.time_period ?? '',
    last: last ?? observations[observations.length - 1]?.time_period ?? '',
  };
}

/**
 * The requested series of a `+` key that came back empty: the page at `offset`
 * in key order, and how many there are in all — or undefined when none is
 * missing.
 *
 * A requested series is one combination of each position's members, a `*`
 * position staying `*`. Its rank is its place in key order, the last position
 * fastest: a mixed-radix number with one digit per position. Ranks are `BigInt`
 * because a key the portal accepts can name more than 2^53 combinations. A
 * combination is returned when an observation in `returned` (the full result
 * before any staged preview) carries its code at every literal position, and
 * each returned series has exactly one, so the count is the combinations less
 * the distinct returned ranks.
 *
 * Missing series number k has rank k plus the returned ranks at or before it,
 * so a page is computed from the sorted ranks, never walked to: work grows with
 * the returned series and the page, not with the offset or the combinations.
 *
 * With period bounds, readHistory checks just this page without bounds or N.
 * The per-position union may also return combinations outside the page, so
 * only its exact ranks contribute. Undefined history means the check failed.
 *
 * A key with one combination is skipped: the result is non-empty, so it was
 * returned.
 */
export async function findMissingSeries(
  keyMembers: readonly (readonly string[])[],
  returned: readonly Observation[],
  { limit, offset }: { limit: number; offset: number },
  readHistory?: (key: string) => Promise<readonly Observation[] | undefined>,
): Promise<MissingSeriesPage | undefined> {
  if (keyMembers.every((members) => members.length === 1)) return;

  const positions = keyMembers.map((members) => ({
    members,
    radix: BigInt(members.length),
    digits:
      members[0] === '*'
        ? undefined
        : new Map(members.map((code, index) => [code, BigInt(index)] as const)),
  }));

  const parseRank = (seriesKey: string): bigint | undefined => {
    const codes = seriesKey.split('.');
    let rank = 0n;
    for (const [position, { digits, radix }] of positions.entries()) {
      const digit = digits ? digits.get(codes[position] ?? '') : 0n;
      if (digit === undefined) return;
      rank = rank * radix + digit;
    }
    return rank;
  };
  const ranks = new Map<string, bigint | undefined>();
  /** The rank of the combination a series falls in, or undefined for one the key did not name. */
  const rankOf = (seriesKey: string): bigint | undefined => {
    if (!ranks.has(seriesKey)) ranks.set(seriesKey, parseRank(seriesKey));
    return ranks.get(seriesKey);
  };
  const seriesKeyAt = (rank: bigint): string => {
    const codes: (string | undefined)[] = [];
    let rest = rank;
    for (const { members, radix } of positions.toReversed()) {
      codes.push(members[Number(rest % radix)]);
      rest /= radix;
    }
    return codes.reverse().join('.');
  };

  const returnedRanks = [...new Set(returned.map((obs) => rankOf(obs.series_key)))]
    .filter((rank) => rank !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const combinations = positions.reduce((product, { radix }) => product * radix, 1n);
  const total = combinations - BigInt(returnedRanks.length);
  if (total === 0n) return;

  const start = BigInt(offset);
  const end = start + BigInt(limit) < total ? start + BigInt(limit) : total;
  /** The page's ranks, each with the out-of-range observations its series has. */
  const page = new Map<bigint, { key: string; observed: Observation[] }>();
  let passed = 0;
  for (let place = start; place < end; place++) {
    let next = returnedRanks[passed];
    while (next !== undefined && next <= place + BigInt(passed)) next = returnedRanks[++passed];
    const rank = place + BigInt(passed);
    page.set(rank, { key: seriesKeyAt(rank), observed: [] });
  }
  let unchecked = false;
  if (readHistory && page.size) {
    const codes = positions.map(() => new Set<string>());
    for (const { key } of page.values()) {
      for (const [index, code] of key.split('.').entries()) codes[index]?.add(code);
    }
    const history = await readHistory(codes.map((set) => [...set].join('+')).join('.'));
    unchecked = history === undefined;
    for (const obs of history ?? []) {
      const rank = rankOf(obs.series_key);
      if (rank !== undefined) page.get(rank)?.observed.push(obs);
    }
  }

  return {
    count: Number(total),
    listed: [...page.values()].map(({ key, observed }) =>
      observed.length > 0
        ? {
            series_key: key,
            reason: 'no_data_in_range',
            available_range: observedRange(observed),
          }
        : { series_key: key, reason: unchecked ? 'not_checked' : 'no_data' },
    ),
    ...(end < total ? { nextOffset: Number(end) } : {}),
  };
}

/**
 * The page as `content[]` lines: a heading naming the entries shown out of
 * `count` and the offset that continues them, then one table row per entry. A
 * page past the end has no table.
 */
export function formatMissingSeries(
  listed: readonly MissingSeries[],
  count: number,
  nextOffset: number | undefined,
): string[] {
  const label = '\n**Requested series with no observations** — ';
  if (listed.length === 0)
    return [
      `${label}none of the ${count} on this page: missing_series_offset is past the last one`,
    ];

  const last = nextOffset ?? count;
  const first = last - listed.length + 1;
  const shown = first === last ? `entry ${last}` : `entries ${first}–${last}`;
  const extent = listed.length === count ? `${count}` : `${shown} of ${count}`;
  const continues =
    nextOffset === undefined ? '' : ` (missing_series_offset=${nextOffset} continues)`;
  const explanation = listed.some((entry) => entry.reason === 'not_checked')
    ? 'not_checked means the history lookup failed'
    : 'the reason is the error a query for that series alone returns';
  return [
    `${label}${extent}, in key order${continues}; ${explanation}\n`,
    '| Series Key | Reason | Data Spans |',
    '|:-----------|:-------|:-----------|',
    ...listed.map(({ available_range, reason, series_key }) => {
      const span = available_range
        ? `${tableCell(available_range.first)} – ${tableCell(available_range.last)}`
        : '—';
      return `| ${tableCell(series_key)} | ${reason} | ${span} |`;
    }),
  ];
}
