/** Discovery spelling and literal punctuation on code pages. */
import { expect, it } from 'vitest';
import { createFilterMatcher, projectCodelist } from '@/mcp-server/codelist-page.js';

const entries = [
  { id: 'TUR', name: 'Türkiye' },
  { id: 'CIV', name: 'Côte d’Ivoire' },
  { id: 'A-B', name: 'A-B', nameIsFallback: true as const },
  { id: 'AGE', name: '10-49 St. ( ) % + ,,' },
  { id: 'CUR', name: 'Curaçao' },
  { id: 'CUX', name: 'Curaçao and Sint Maarten' },
  { id: 'NPL', name: 'Non-performing loans' },
  { id: 'NPL2', name: 'Nonperforming loans' },
];

function ids(filter: string) {
  return projectCodelist(entries, { filter }).codelist.map(({ id }) => id);
}

it('preserves literal punctuation and AND across fields', () => {
  expect(ids('10-49 St. ( ) % + .')).toEqual(['AGE']);
  expect(ids(',,')).toEqual(['AGE']);
  expect(ids('TUR,kiye')).toEqual(['TUR']);
  expect(ids('-')).toEqual(['A-B', 'AGE', 'NPL']);
  for (const token of ['AB', '1049', '\u0301', '!!!']) expect(ids(token)).toEqual([]);
});

it('matches folded names in either direction before slicing', () => {
  expect(ids("Cote d'Ivoire")).toEqual(['CIV']);
  expect(ids('Turkiye')).toEqual(['TUR']);
  for (const token of ['nonperforming', 'non-performing', 'non–performing'])
    expect(ids(token)).toEqual(['NPL', 'NPL2']);
  expect(projectCodelist(entries, { filter: 'curacao', offset: 1, limit: 1 })).toMatchObject({
    matched_count: 2,
    codelist: [entries[5]],
  });
});

it('folds both token and label in linear CPU time', { timeout: 0 }, () => {
  function cpu(text: string) {
    const start = process.threadCpuUsage();
    for (let i = 0; i < 3; i++) createFilterMatcher(text)({ id: 'A', name: text });
    const elapsed = process.threadCpuUsage(start);
    return elapsed.user + elapsed.system;
  }
  for (const [shape, base] of [
    ['7', 5000],
    ['a–é', 300],
    ['§1 x', 250],
    ['  \r\n', 250],
    ['\u0301', 1000],
  ] as const) {
    const make = (n: number) => `${shape.repeat(n)}\ny`;
    for (let factor = 2; factor <= 64; factor *= 2) {
      let best = Infinity;
      for (let i = 0; i < 4; i++) {
        const small = cpu(make(base));
        best = Math.min(best, cpu(make(base * factor)) / Math.max(small, 1));
      }
      expect(best, shape).toBeLessThan(4 * factor);
    }
  }
});
