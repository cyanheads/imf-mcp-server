/**
 * @fileoverview Resolve SDMX key members and recognize unions expressible as a single dimension key.
 * @module mcp-server/dataset-key
 */

import { alpha2ByAlpha3, alpha3ByAlpha2 } from '@/services/imf-sdmx/country-codes.js';
import type { CodelistEntry, Dimension } from '@/services/imf-sdmx/types.js';

const MAX_CODE_SUGGESTIONS = 5;

/** The codelist spelling of `code`: an exact match first, then a case-insensitive one. */
export function resolveCode(code: string, codelist: readonly CodelistEntry[]): string | undefined {
  const lower = code.toLowerCase();
  return (
    codelist.find((entry) => entry.id === code) ??
    codelist.find((entry) => entry.id.toLowerCase() === lower)
  )?.id;
}

/** True when `a` and `b` differ by at most one insertion, deletion, or substitution. */
function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < shorter.length && shorter[i] === longer[i]) i++;
  return shorter.length === longer.length
    ? shorter.slice(i + 1) === longer.slice(i + 1)
    : shorter.slice(i) === longer.slice(i + 1);
}

/**
 * Up to {@link MAX_CODE_SUGGESTIONS} codes nearest `code`: its ISO counterpart alone when the
 * codelist holds it (US → USA, USA → US), else, compared case-insensitively in codelist
 * order, the codes it is a prefix of (NGDP_RPC → NGDP_RPCH), or failing those, the codes one
 * edit away (USB → USA).
 */
export function nearestCodes(code: string, codelist: readonly CodelistEntry[]): string[] {
  const lower = code.toLowerCase();
  const upper = code.toUpperCase();
  const counterpart = alpha3ByAlpha2.get(upper) ?? alpha2ByAlpha3.get(upper);
  if (counterpart) {
    const listed = resolveCode(counterpart, codelist);
    if (listed) return [listed];
  }
  const ids = codelist.map((entry) => entry.id);
  const prefixed = ids.filter((id) => id.toLowerCase().startsWith(lower));
  const near =
    prefixed.length > 0 ? prefixed : ids.filter((id) => withinOneEdit(lower, id.toLowerCase()));
  return near.slice(0, MAX_CODE_SUGGESTIONS);
}

type WholeKeys =
  { kind: 'exact'; key: string } | { kind: 'broader'; additional: bigint } | { kind: 'wildcard' };

/** Prove grid equivalence by counting distinct tuples, without expanding their Cartesian product. */
export function foldWholeKeys(key: string, dimensions: Dimension[]): WholeKeys | undefined {
  if (dimensions.length < 2 || !key.includes('+')) return undefined;
  const tuples = new Set<string>();
  const positions = dimensions.map(({ codelist }) => ({ codelist, members: new Set<string>() }));
  for (const part of key.split('+')) {
    const codes = part.split('.').map((value) => value.trim());
    if (codes.length !== dimensions.length || codes.includes('')) return undefined;
    const resolved = positions.map(({ codelist, members }, index) => {
      const code = codes[index];
      if (code === undefined) throw new Error('Missing dimension in a validated key');
      const canonical = resolveCode(code, codelist) ?? code;
      members.add(canonical);
      return canonical;
    });
    tuples.add(resolved.join('.'));
  }
  if (positions.some(({ members }) => members.size > 1 && members.has('*')))
    return { kind: 'wildcard' };
  const additional =
    positions.reduce((size, { members }) => size * BigInt(members.size), 1n) - BigInt(tuples.size);
  if (additional > 0n) return { kind: 'broader', additional };
  return { kind: 'exact', key: positions.map(({ members }) => [...members].join('+')).join('.') };
}
