/**
 * @fileoverview Tests for the missing-series page (#60, #91): which requested
 * series a page holds, checked against a brute-force expansion of small keys,
 * that reaching a page costs no reads for the combinations it skips, and that
 * positions past `Number.MAX_SAFE_INTEGER` stay exact.
 * @module tests/mcp-server/missing-series.test
 */

import { describe, expect, it } from 'vitest';
import { findMissingSeries, formatMissingSeries } from '@/mcp-server/missing-series.js';

const obs = (series_key: string, time_period = '2024') => ({
  series_key,
  time_period,
  value: 1.5,
  status: null,
});

const keysOf = (page: Awaited<ReturnType<typeof findMissingSeries>>) =>
  page?.listed.map((entry) => entry.series_key);

/** Every requested combination in key order, the last position fastest. */
const expand = (keyMembers: string[][]): string[] =>
  keyMembers.reduce<string[]>(
    (prefixes, members) =>
      prefixes.flatMap((prefix) => members.map((code) => (prefix ? `${prefix}.${code}` : code))),
    [''],
  );

/** A repeatable pseudo-random source (mulberry32), so a failing key can be replayed. */
function seeded(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

describe('findMissingSeries', () => {
  // Replay the identical keys for each paging policy so failures identify the boundary.
  const offsets = ['first', 'second', 'middle', 'end', 'past'] as const;
  it.each([1, 3, 20, 1_000].flatMap((limit) => offsets.map((position) => ({ limit, position }))))(
    'matches a brute-force expansion of 600 small keys ($position, limit $limit)',
    async ({ limit, position }) => {
      const random = seeded(91);
      let pages = 0;
      for (let round = 0; round < 600; round++) {
        const keyMembers = Array.from({ length: 1 + random(4) }, (_, position) =>
          random(5) === 0
            ? ['*']
            : Array.from({ length: 1 + random(5) }, (_, index) => `${'ABCD'[position]}${index}`),
        );
        const requested = expand(keyMembers);
        const concrete = (cell: string, code = 'X0') => cell.replaceAll('*', code);
        const returnedCells = new Set(requested.filter(() => random(3) === 0));
        const laterCells = new Set(requested.filter(() => random(4) === 0));
        const returned = [
          // Two series behind one `*` combination count once; a stray series counts for none.
          ...[...returnedCells].flatMap((cell) => [obs(concrete(cell)), obs(concrete(cell, 'X1'))]),
          obs('Z9.Z9.Z9.Z9'),
        ];
        const unfiltered = [
          ...returned,
          ...[...laterCells].flatMap((cell) => [
            obs(concrete(cell), '1990'),
            obs(concrete(cell), '1999'),
          ]),
        ];
        const missing = requested.filter((cell) => !returnedCells.has(cell));
        const entries = missing.map((series_key) =>
          laterCells.has(series_key)
            ? {
                series_key,
                reason: 'no_data_in_range',
                available_range: { first: '1990', last: '1999' },
              }
            : { series_key, reason: 'no_data' },
        );

        const offset = {
          first: 0,
          second: 1,
          middle: Math.floor(missing.length / 2),
          end: missing.length,
          past: 5_000,
        }[position];
        const page = await findMissingSeries(
          keyMembers,
          returned,
          { limit, offset },
          async () => unfiltered,
        );
        if (requested.length === 1 || missing.length === 0) {
          expect(page).toBeUndefined();
          continue;
        }
        pages++;
        const end = offset + limit;
        expect(page, JSON.stringify({ keyMembers, limit, offset })).toEqual({
          count: missing.length,
          listed: entries.slice(offset, end),
          ...(end < missing.length ? { nextOffset: end } : {}),
        });
      }
      expect(pages).toBeGreaterThan(250);
    },
  );

  it('spans every series behind one * combination in its range', async () => {
    const page = await findMissingSeries(
      [['USA', 'VEN'], ['*'], ['M']],
      [obs('USA.PCPI.M', '2020-M01')],
      { limit: 20, offset: 0 },
      async () => [
        obs('VEN.PCPI.M', '2011-M01'),
        obs('VEN.PCPIE.M', '2016-M12'),
        obs('USA.PCPI.M', '2020-M01'),
      ],
    );

    expect(page).toEqual({
      count: 1,
      listed: [
        {
          series_key: 'VEN.*.M',
          reason: 'no_data_in_range',
          available_range: { first: '2011-M01', last: '2016-M12' },
        },
      ],
    });
  });

  it('reads only the missing page, retains wildcards and ignores extra cross-products', async () => {
    const keys: string[] = [];
    const members = [['A', 'B', 'C'], ['X', 'Y'], ['*']];
    const returned = [obs('A.X.M'), obs('C.Y.M')];
    const read = async (key: string) => {
      keys.push(key);
      return [obs('B.Y.M', '2010'), obs('C.Y.M', '2013'), obs('B.X.A', '2001')];
    };
    const page = await findMissingSeries(members, returned, { limit: 2, offset: 2 }, read);
    expect(keys).toEqual(['B+C.Y+X.*']);
    expect(page).toEqual({
      count: 4,
      listed: [
        {
          series_key: 'B.Y.*',
          reason: 'no_data_in_range',
          available_range: { first: '2010', last: '2010' },
        },
        { series_key: 'C.X.*', reason: 'no_data' },
      ],
    });
    expect(await findMissingSeries(members, returned, { limit: 1, offset: 4 }, read)).toEqual({
      count: 4,
      listed: [],
    });
    expect(keys).toHaveLength(1);
  });

  it('leaves the cause unknown if the history check failed', async () => {
    const page = await findMissingSeries(
      [['A', 'B']],
      [obs('A')],
      { limit: 1, offset: 0 },
      async () => undefined,
    );
    expect(page?.listed).toEqual([{ series_key: 'B', reason: 'not_checked' }]);
    expect(formatMissingSeries(page!.listed, 1, undefined).join('\n')).toContain('not_checked');
    expect(formatMissingSeries(page!.listed, 1, undefined)[0]).not.toContain('error a query');
  });

  it('reads no more of the key for a page billions of combinations in than for the first', async () => {
    // 40^6 = 4,096,000,000 combinations, 5,000 of them returned in two blocks.
    let reads = 0;
    const counted = (members: string[]) =>
      new Proxy(members, {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^\d+$/.test(property)) reads++;
          return Reflect.get(target, property, receiver);
        },
      });
    const positions = 6;
    const radix = 40;
    const limit = 20;
    const keyMembers = Array.from({ length: positions }, (_, position) =>
      counted(Array.from({ length: radix }, (_, index) => `${'ABCDEF'[position]}${index}`)),
    );
    const at = (rank: number) =>
      Array.from({ length: positions }, (_, position) => {
        const digit = Math.floor(rank / radix ** (positions - 1 - position)) % radix;
        return `${'ABCDEF'[position]}${digit}`;
      }).join('.');
    const returned = Array.from({ length: 5_000 }, (_, index) =>
      obs(at(index < 2_500 ? index : 2_000_000_000 + index)),
    );
    const missingCount = radix ** positions - 5_000;

    const readsAt = async (offset: number) => {
      reads = 0;
      const page = await findMissingSeries(keyMembers, returned, { limit, offset });
      return { page, reads };
    };
    const first = await readsAt(0);
    const deep = await readsAt(2_000_000_000);
    const last = await readsAt(missingCount - limit);

    // The first 2,500 combinations returned, so the list opens at the 2,501st.
    expect(keysOf(first.page)?.[0]).toBe(at(2_500));
    // 2,500 returned before it and the second block, at 2,000,002,500, straight after.
    expect(keysOf(deep.page)?.[0]).toBe(at(2_000_005_000));
    expect(keysOf(last.page)?.at(-1)).toBe('A39.B39.C39.D39.E39.F39');
    expect(last.page?.count).toBe(missingCount);
    expect(last.page).not.toHaveProperty('nextOffset');
    // One read per member to index the key, one per position to test for *, then the page's own codes.
    const bound = positions * (2 * radix + 1) + positions * limit;
    for (const { reads: visited } of [first, deep, last]) {
      expect(visited).toBeLessThanOrEqual(bound);
      expect(visited).toBe(first.reads);
    }
  });

  it('keeps positions past Number.MAX_SAFE_INTEGER exact', async () => {
    // 100 codes at each of 12 positions: a combination's place reads off in base 100.
    const keyMembers = Array.from({ length: 12 }, () =>
      Array.from({ length: 100 }, (_, index) => String(index).padStart(2, '0')),
    );
    const returned = [
      obs('00.00.00.00.00.00.00.00.00.00.00.00'),
      obs('00.00.00.00.00.00.00.00.00.00.00.01'),
    ];

    const page = await findMissingSeries(keyMembers, returned, {
      limit: 2,
      offset: 9_007_199_254_740_991,
    });

    // Two returned combinations sit before it: 9,007,199,254,740,993 has no double of its own.
    expect(keysOf(page)).toEqual([
      '00.00.00.00.90.07.19.92.54.74.09.93',
      '00.00.00.00.90.07.19.92.54.74.09.94',
    ]);
    expect(page?.count).toBe(1e24);
  });
});

describe('formatMissingSeries', () => {
  const entries = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      series_key: `C${index}.X.A`,
      reason: 'no_data' as const,
    }));
  const heading = (lines: string[]) => lines[0]?.trim();
  const REASON = '; the reason is the error a query for that series alone returns';
  const LABEL = '**Requested series with no observations** — ';

  it.each([
    ['the whole list', 26, 26, undefined, '26, in key order'],
    ['a list of one', 1, 1, undefined, '1, in key order'],
    [
      'a first page',
      20,
      26,
      20,
      'entries 1–20 of 26, in key order (missing_series_offset=20 continues)',
    ],
    [
      'a middle page',
      5,
      26,
      15,
      'entries 11–15 of 26, in key order (missing_series_offset=15 continues)',
    ],
    ['a page ending at the total', 6, 26, undefined, 'entries 21–26 of 26, in key order'],
    ['a one-entry last page', 1, 26, undefined, 'entry 26 of 26, in key order'],
  ])('heads %s by the entries it shows', (_, listed, count, nextOffset, extent) => {
    const lines = formatMissingSeries(entries(listed), count, nextOffset);

    expect(heading(lines)).toBe(`${LABEL}${extent}${REASON}`);
    expect(lines).toContain('| Series Key | Reason | Data Spans |');
    expect(lines.filter((line) => line.startsWith('| C'))).toHaveLength(listed);
  });

  it('renders no table for an empty page, and still gives the count', () => {
    expect(formatMissingSeries([], 26, undefined)).toEqual([
      `\n${LABEL}none of the 26 on this page: missing_series_offset is past the last one`,
    ]);
  });
});
