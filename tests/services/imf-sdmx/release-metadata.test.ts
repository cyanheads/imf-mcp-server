/**
 * @fileoverview The release-metadata cells and the attribute list that asks for
 * them, over every shape the IMF publishes (237 dataflows, 2026-12-15) and the
 * shapes that establish no value.
 * @module tests/services/imf-sdmx/release-metadata.test
 */

import { describe, expect, it } from 'vitest';
import {
  decodeReleaseMetadata,
  releaseAttributeList,
} from '@/services/imf-sdmx/release-metadata.js';

describe('releaseAttributeList', () => {
  const ALL = ['DOI', 'PUBLICATION_DATE', 'UPDATE_DATE', 'METHODOLOGY_NOTES'];

  it('requests a country note alongside release dates only when asked', () => {
    const structure = {
      attributeIds: ['STATUS'],
      datasetAttributeIds: ['UPDATE_DATE'],
      countryMethodologyNotes: true as const,
    };
    expect(releaseAttributeList(structure, false)).toBe('STATUS,UPDATE_DATE');
    expect(releaseAttributeList(structure, true)).toBe('STATUS,UPDATE_DATE,METHODOLOGY_NOTES');
  });

  it.each([
    [['SCALE', 'STATUS'], ALL, false, 'SCALE,STATUS,PUBLICATION_DATE,UPDATE_DATE'],
    [['SCALE', 'STATUS'], ALL, true, 'SCALE,STATUS,PUBLICATION_DATE,UPDATE_DATE,METHODOLOGY_NOTES'],
    [['SCALE'], ['UPDATE_DATE', 'PUBLICATION_DATE'], true, 'SCALE,PUBLICATION_DATE,UPDATE_DATE'],
    [['SCALE'], ['METHODOLOGY_NOTES'], true, 'SCALE,METHODOLOGY_NOTES'],
    [['SCALE'], ['METHODOLOGY_NOTES'], false, undefined],
    [['SCALE'], ['DOI'], true, undefined],
    [['SCALE'], [], true, undefined],
    [[], ['PUBLICATION_DATE'], false, 'PUBLICATION_DATE'],
  ])(
    '%j with %j on the dataset (notes %s) asks for %s',
    (attributeIds, datasetAttributeIds, notes, list) => {
      expect(releaseAttributeList({ attributeIds, datasetAttributeIds }, notes)).toBe(list);
    },
  );
});

describe('decodeReleaseMetadata', () => {
  const DEFINITIONS = [
    { id: 'PUBLICATION_DATE' },
    { id: 'UPDATE_DATE' },
    { id: 'METHODOLOGY_NOTES' },
  ];

  it.each([
    '2026-12-15T07:47:02.654885800Z',
    '2025-10-01T13:00:00Z',
    '2026-03-04T15:00:00.123456Z',
  ])('returns the date %s exactly as published', (date) => {
    expect(decodeReleaseMetadata(DEFINITIONS, [[date], null, null], false)).toEqual({
      publicationDate: date,
      updateDate: null,
    });
  });

  it('reads each cell by its definition’s position, not by its own', () => {
    expect(
      decodeReleaseMetadata(
        [{ id: 'TITLE' }, { id: 'UPDATE_DATE' }, { id: 'PUBLICATION_DATE' }],
        [['Title'], ['2026-02-02T00:00:00Z'], ['2026-01-01T00:00:00Z']],
        false,
      ),
    ).toEqual({ publicationDate: '2026-01-01T00:00:00Z', updateDate: '2026-02-02T00:00:00Z' });
  });

  it.each([
    [
      'a localized note, line breaks kept',
      [{ en: 'First.\n \nSecond “quoted” | `x`.' }],
      'First.\n \nSecond “quoted” | `x`.',
    ],
    ['a null cell', null, null],
    ['an empty list', [], null],
    ['a null entry', [null], null],
    ['a blank text', [{ en: '  ' }], null],
    ['an entry without an English text', [{ fr: 'Note' }], null],
    ['a text that is no string', [{ en: 7 }], null],
    ['two entries, which name no single note', [{ en: 'a' }, { en: 'b' }], null],
  ])('reads %s', (_, cell, note) => {
    expect(
      decodeReleaseMetadata(DEFINITIONS, [null, null, cell], true).datasetMethodologyNotes,
    ).toBe(note);
  });

  it.each([
    ['no attribute row', DEFINITIONS, undefined],
    ['a row shorter than its definitions', DEFINITIONS, []],
    ['no definitions', undefined, [['2026-01-01T00:00:00Z']]],
    ['definitions of other attributes', [{ id: 'DOI' }], [['10.5089/x']]],
  ])('reports null for a response with %s', (_, definitions, cells) => {
    expect(decodeReleaseMetadata(definitions, cells, true)).toEqual({
      publicationDate: null,
      updateDate: null,
      datasetMethodologyNotes: null,
    });
  });

  it('leaves the note off when it was not asked for', () => {
    expect(
      decodeReleaseMetadata(DEFINITIONS, [null, null, [{ en: 'x' }]], false),
    ).not.toHaveProperty('datasetMethodologyNotes');
  });
});
