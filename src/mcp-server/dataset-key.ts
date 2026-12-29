/**
 * @fileoverview Resolve SDMX key members and recognize unions expressible as a single dimension key.
 * @module mcp-server/dataset-key
 */

import type { TypedFail } from '@cyanheads/mcp-ts-core';
import { alpha2ByAlpha3, alpha3ByAlpha2, imfByAlias } from '@/services/imf-sdmx/country-codes.js';
import type { CodelistEntry, DataflowStructure, Dimension } from '@/services/imf-sdmx/types.js';

const MAX_CODE_SUGGESTIONS = 5;

/** The codelist spelling of `code`: an exact match first, then a case-insensitive one. */
function resolveCode(code: string, codelist: readonly CodelistEntry[]): string | undefined {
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
 * Up to {@link MAX_CODE_SUGGESTIONS} codes nearest `code`: its IMF or ISO counterpart alone when the
 * codelist holds it (US → USA, USA → US), else, compared case-insensitively in codelist
 * order, the codes it is a prefix of (NGDP_RPC → NGDP_RPCH), or failing those, the codes one
 * edit away (USB → USA).
 */
function nearestCodes(code: string, codelist: readonly CodelistEntry[]): string[] {
  const lower = code.toLowerCase();
  const upper = code.toUpperCase();
  for (const counterpart of [
    imfByAlias.get(upper),
    alpha3ByAlpha2.get(upper) ?? alpha2ByAlpha3.get(upper),
  ]) {
    if (!counterpart) continue;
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
function foldWholeKeys(key: string, dimensions: Dimension[]): WholeKeys | undefined {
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

/** A key code missing from its position's codelist, as `invalid_key_code` reports it. */
interface InvalidKeyCode {
  /** Another dimension whose codelist holds the code, when one does. */
  belongsTo?: string;
  code: string;
  dimension: string;
  /** One-based key position. */
  position: number;
  suggestions: string[];
}

/** One rejected code as the error message names it, with its correction when there is one. */
function describeInvalidCode({
  belongsTo,
  code,
  dimension,
  position,
  suggestions,
}: InvalidKeyCode): string {
  const notes = [
    ...(belongsTo ? [`belongs to ${belongsTo}, not ${dimension}`] : []),
    ...(suggestions.length > 0 ? [`nearest ${dimension} codes: ${suggestions.join(', ')}`] : []),
  ];
  const detail =
    notes.length > 0
      ? notes.join(' — ')
      : `no close match; page the ${dimension} codes with imf_get_database (dimension_id=${dimension}, codelist_filter)`;
  return `position ${position} (${dimension}) '${code}' — ${detail}`;
}

/** Members dropped from one key position: how many were empty, how many repeated a code. */
interface DroppedAtPosition {
  dimension: string;
  duplicate: number;
  empty: number;
  index: number;
}

/** The dropped-member notice text: one entry per position that lost a member, then the key queried. */
function droppedMembersNotice(positions: DroppedAtPosition[], key: string): string {
  const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  const entries = positions.map(({ dimension, duplicate, empty, index }) => {
    const counts = [
      ...(empty > 0 ? [plural(empty, 'empty + member')] : []),
      ...(duplicate > 0 ? [plural(duplicate, 'duplicate + member')] : []),
    ];
    return `position ${index + 1} (${dimension}): ${counts.join(', ')}`;
  });
  return `Dropped from the key before the query — ${entries.join('; ')}. Queried as ${key}.`;
}

/**
 * The notice for + members dropped from the key, or undefined when none were:
 * per position, how many members were empty and how many repeated a code
 * already listed, and the key that was queried instead. `sent` holds each
 * position's trimmed members as given, `kept` the ones queried, and
 * `dimensions` each position's dimension id.
 */
function describeDroppedMembers(
  sent: string[][],
  kept: string[][],
  dimensions: readonly { id: string }[],
  key: string,
): string | undefined {
  const dropped = sent.flatMap((members, index) => {
    const empty = members.filter((member) => member === '').length;
    const duplicate = members.length - empty - (kept[index]?.length ?? 0);
    const dimension = dimensions[index]?.id ?? 'unknown';
    return empty > 0 || duplicate > 0 ? [{ dimension, duplicate, empty, index }] : [];
  });
  if (dropped.length === 0) return;
  return droppedMembersNotice(dropped, key);
}

/** Validate and canonicalize the key before either observations or coverage are requested. */
export function validateDatasetKey(
  rawKey: string,
  structure: DataflowStructure,
  fail: TypedFail<
    | 'key_dimension_mismatch'
    | 'empty_key_segment'
    | 'wildcard_in_code_list'
    | 'invalid_key_code'
    | 'key_too_long'
  >,
) {
  /**
   * The portal matches codes case- and whitespace-sensitively, answering a
   * padded or lowercased code with HTTP 200 and zero series. Trim every
   * position and + member here; the codelist check below restores each code's
   * canonical spelling. Empty and repeated + members are dropped in the same
   * step: the portal ignores an empty member but counts a repeated one toward
   * its URL-length limit, and a position whose members were all blank is left
   * empty so it fails as one. Every check below sees the key that is sent.
   */
  const originalSegments = rawKey.split('.');
  const expectedDims = structure.dimensions.length;
  const whole =
    originalSegments.length !== expectedDims
      ? foldWholeKeys(rawKey, structure.dimensions)
      : undefined;
  if (whole && whole.kind !== 'exact') {
    const detail =
      whole.kind === 'broader'
        ? `combining their positions would select ${whole.additional} additional combinations`
        : 'a wildcard shares a position with a literal code across the keys';
    throw fail('key_dimension_mismatch', `The input joins whole series keys with +; ${detail}.`, {
      keySegments: originalSegments.length,
      expectedDimensions: expectedDims,
      keyFormat: structure.keyFormat,
      recovery: {
        hint: 'Send the whole series keys in separate calls, or group only keys that form an exact grid.',
      },
    });
  }
  const sentMembers = (whole?.key ?? rawKey)
    .split('.')
    .map((segment) => segment.split('+').map((member) => member.trim()));
  const keySegments = sentMembers.map((members) =>
    [...new Set(members.filter((member) => member !== ''))].join('+'),
  );
  const trimmedKey = keySegments.join('.');
  const namePositions = (indexes: number[]) =>
    indexes
      .map((index) => `${index + 1} (${structure.dimensions[index]?.id ?? 'unknown'})`)
      .join(', ');

  // Validate key dimension count
  if (keySegments.length !== expectedDims) {
    throw fail(
      'key_dimension_mismatch',
      `Key has ${keySegments.length} segment(s) but dataflow '${structure.dataflowId}' has ${expectedDims} dimension(s) (${structure.keyFormat})`,
      {
        keySegments: keySegments.length,
        expectedDimensions: expectedDims,
        keyFormat: structure.keyFormat,
      },
    );
  }

  /**
   * Reject blank positions before the data fetch. An empty segment is not a
   * wildcard upstream — it matches zero series and returns HTTP 200, which
   * would surface as a `no_data` blaming the codes. Rejecting names the `*`
   * that does wildcard the position, and keeps a template-substitution slip
   * from silently widening a one-series query to the whole dimension.
   */
  const blankPositions = keySegments.flatMap((segment, index) => (segment === '' ? [index] : []));
  if (blankPositions.length > 0) {
    const blankList = blankPositions.some((index) => (sentMembers[index]?.length ?? 0) > 1)
      ? ' A + list whose members are all blank is empty too.'
      : '';
    /**
     * The key and * are what the caller sends back, so content[] renders them
     * as code spans rather than escaping them to \*. The key format names
     * dimensions, never a value the caller sends, and stays escaped text.
     */
    throw fail(
      'empty_key_segment',
      `Key '${trimmedKey}' leaves position ${namePositions(blankPositions)} empty.${blankList} An empty position matches no series — use * to match every code there. Key format: ${structure.keyFormat}`,
      {
        key: trimmedKey,
        emptyPositions: blankPositions.map((index) => index + 1),
        keyFormat: structure.keyFormat,
      },
      { literals: [trimmedKey, '*'] },
    );
  }

  /**
   * `*` inside a + list is not a wildcard upstream: the portal drops it and
   * answers for the listed codes alone (USA+* returns USA only), a silent
   * subset of what the caller asked for.
   */
  const wildcardPositions = keySegments.flatMap((segment, index) => {
    const members = segment.split('+');
    return members.length > 1 && members.includes('*') ? [index] : [];
  });
  if (wildcardPositions.length > 0) {
    throw fail(
      'wildcard_in_code_list',
      `Key '${trimmedKey}' combines * with other codes at position ${namePositions(wildcardPositions)}. The portal ignores * inside a + list and returns only the listed codes — use * alone to match every code there, or list the codes. Key format: ${structure.keyFormat}`,
      {
        key: trimmedKey,
        positions: wildcardPositions.map((index) => index + 1),
        keyFormat: structure.keyFormat,
      },
      { literals: [trimmedKey, '*'] },
    );
  }

  /**
   * Resolve every code against its own dimension's codelist before the fetch.
   * An unknown code otherwise comes back as HTTP 200 with zero series and is
   * misdiagnosed as missing coverage. `*` and positions whose codelist resolved
   * empty pass through unchecked. Two spellings of one code resolve to one
   * member, so the repeat is dropped here, as an exact one was above.
   */
  const invalidCodes: InvalidKeyCode[] = [];
  const keyMembers = keySegments.map((segment, index) => {
    const dimension = structure.dimensions[index];
    const members = segment.split('+');
    if (!dimension || dimension.codelist.length === 0) return members;
    const resolved = members.map((member) => {
      if (member === '*') return member;
      const canonical = resolveCode(member, dimension.codelist);
      if (canonical) return canonical;
      const belongsTo = structure.dimensions.find(
        (other) => other !== dimension && resolveCode(member, other.codelist),
      )?.id;
      invalidCodes.push({
        position: index + 1,
        dimension: dimension.id,
        code: member,
        suggestions: nearestCodes(member, dimension.codelist),
        ...(belongsTo ? { belongsTo } : {}),
      });
      return member;
    });
    return [...new Set(resolved)];
  });
  if (invalidCodes.length > 0) {
    throw fail(
      'invalid_key_code',
      `Key '${trimmedKey}' uses ${invalidCodes.length} code(s) not in the codelist for their position: ${invalidCodes.map(describeInvalidCode).join('; ')}. Key format: ${structure.keyFormat}`,
      { key: trimmedKey, invalidCodes, keyFormat: structure.keyFormat },
      {
        literals: [
          trimmedKey,
          ...invalidCodes.flatMap(({ code, suggestions }) => [code, ...suggestions]),
        ],
      },
    );
  }
  /**
   * The normalized key: trimmed, in codelist spelling, with no empty or
   * repeated member. It drives the data request, both availability probes,
   * every message, and the `key` echo; `keyMembers` holds its codes per position.
   */
  const key = keyMembers.map((members) => members.join('+')).join('.');

  const notices: string[] = [];
  if (whole)
    notices.push(`Queried as ${key}, which selects the same series as the joined whole keys.`);
  const droppedNotice = describeDroppedMembers(sentMembers, keyMembers, structure.dimensions, key);
  if (droppedNotice) notices.push(droppedNotice);

  /**
   * The portal refuses a request URL past its length limit without saying
   * which part is long; the position listing the most characters is the one
   * a `*` or a split shortens most.
   */
  const keyTooLong = () => {
    const lengths = keyMembers.map((members) => encodeURIComponent(members.join('+')).length);
    const index = lengths.indexOf(Math.max(...lengths));
    const memberCount = keyMembers[index]?.length ?? 0;
    return fail(
      'key_too_long',
      `Key is too long for one IMF data request — the portal refused the request URL for its length. Its longest part is position ${namePositions([index])}, which lists ${memberCount} code${memberCount === 1 ? '' : 's'}.`,
      {
        position: index + 1,
        dimension: structure.dimensions[index]?.id,
        memberCount,
        keyLength: key.length,
      },
    );
  };
  return { key, keyMembers, notices, keyTooLong };
}
