/**
 * @fileoverview Tests for the shared GFM table-cell escape.
 * @module tests/markdown-table.test
 */

import { describe, expect, it } from 'vitest';
import { tableCell } from '@/mcp-server/markdown-table.js';
import { rowCells } from './helpers/markdown-table.js';

const ESCAPES: Array<[input: string, rendered: string]> = [
  ['a|b', 'a\\|b'],
  ['a`b', 'a\\`b'],
  ['end\\', 'end\\\\'],
  ['p\\|q', 'p\\\\\\|q'],
  ['x\ny', 'x y'],
  ['x\r\ny', 'x y'],
  ['x\ry', 'x y'],
];

describe('tableCell', () => {
  it.each(ESCAPES)('renders %j as %j', (input, rendered) => {
    expect(tableCell(input)).toBe(rendered);
  });

  it('renders null as an em dash and leaves plain text and numbers unchanged', () => {
    expect(tableCell(null)).toBe('—');
    expect(tableCell('USA.NGDP_RPCH.A')).toBe('USA.NGDP_RPCH.A');
    expect(tableCell('3.5')).toBe('3.5');
    expect(tableCell('')).toBe('');
  });

  it('keeps every escaped text in one cell that unescapes to the original, line breaks aside', () => {
    const texts = [...ESCAPES.map(([input]) => input), '\\`|\\', '||', '`\n`'];
    for (const text of texts) {
      const cells = rowCells(`| ${tableCell(text)} | next |`);
      expect.soft(cells).toHaveLength(2);
      expect.soft(cells[0]).not.toMatch(/(^|[^\\])(\\\\)*`/);
      expect.soft(cells[0]?.replace(/\\(.)/g, '$1')).toBe(text.replace(/\r\n|\r|\n/g, ' ').trim());
    }
  });

  it('escapes in time linear in the text length', { timeout: 0 }, () => {
    /** Thread CPU microseconds spent escaping `text` 20 times, best of three runs. */
    const cpuMicros = (text: string): number => {
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run++) {
        const start = process.threadCpuUsage();
        for (let i = 0; i < 20; i++) tableCell(text);
        const spent = process.threadCpuUsage(start);
        best = Math.min(best, spent.user + spent.system);
      }
      return best;
    };
    // A digit run never matches either pattern and spans 5k → 320k (64×); the
    // shapes that match on every character span 1k → 64k (64×).
    const shapes: Array<[name: string, make: (n: number) => string, from: number]> = [
      ['digit run', (n) => '7'.repeat(n), 5_000],
      ['pipes', (n) => '|'.repeat(n), 1_000],
      ['backslashes', (n) => '\\'.repeat(n), 1_000],
      ['CRLF pairs', (n) => '\r\n'.repeat(n / 2), 1_000],
      ['mixed', (n) => '|`\\\r\nx'.repeat(n / 6), 1_002],
    ];
    for (const [name, make, from] of shapes) {
      const small = cpuMicros(make(from));
      const large = cpuMicros(make(from * 64));
      expect.soft(large / Math.max(small, 1), name).toBeLessThan(256);
      expect.soft(large, name).toBeLessThan(250_000);
    }
  });
});
