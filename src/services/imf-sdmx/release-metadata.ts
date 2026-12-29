/**
 * @fileoverview The attributes that identify one release of an IMF dataset: its
 * publication and update dates and its methodology note. They ride the data
 * request itself, so they describe the release the observations came from.
 * @module services/imf-sdmx/release-metadata
 */

import type { DataflowStructure, ReleaseMetadata, SdmxAttributeDef } from './types.js';
import { readLiteralText } from './weo-attributes.js';

const PUBLICATION_DATE = 'PUBLICATION_DATE';
const UPDATE_DATE = 'UPDATE_DATE';
/** IMF uses this identifier at several distinct relationship levels. */
export const METHODOLOGY_NOTES = 'METHODOLOGY_NOTES';

/** The attribute ids of a structure, as a data request names them. */
export type StructureAttributes = Pick<
  DataflowStructure,
  'attributeIds' | 'datasetAttributeIds' | 'countryMethodologyNotes'
>;

/**
 * The `attributes=` value that adds the release metadata to a data response, or
 * undefined when the structure attaches none of it to the dataset, which needs
 * no list. The note is named only when asked for.
 *
 * A list replaces the attributes the portal sends by default, so it names every
 * one the structure declares. Leaving one out drops the cells that hold nothing
 * else, and those null cells are what shows that a `lastNObservations` answer
 * counted padding toward N.
 */
export function releaseAttributeList(
  { attributeIds, datasetAttributeIds, countryMethodologyNotes }: StructureAttributes,
  includeNotes: boolean,
): string | undefined {
  const release = [
    PUBLICATION_DATE,
    UPDATE_DATE,
    ...(includeNotes ? [METHODOLOGY_NOTES] : []),
  ].filter(
    (id) =>
      datasetAttributeIds.includes(id) || (id === METHODOLOGY_NOTES && countryMethodologyNotes),
  );
  return release.length > 0 ? [...attributeIds, ...release].join(',') : undefined;
}

/** The portal sends dataset and country notes as one localized entry: `[{ "en": "…" }]`. */
export function readLocalizedNote(cell: unknown): string | null {
  const entry: unknown = Array.isArray(cell) && cell.length === 1 ? cell[0] : undefined;
  return typeof entry === 'object' && entry !== null && 'en' in entry
    ? readLiteralText(entry.en)
    : null;
}

/**
 * Read the release metadata from a dataset's attribute row, which is positional
 * against `definitions`. Dates stay exactly as published. A value is null when the
 * response does not define it, carries no cell for it, or carries a null one.
 */
export function decodeReleaseMetadata(
  definitions: SdmxAttributeDef[] | undefined,
  cells: unknown[] | undefined,
  includeNotes: boolean,
): ReleaseMetadata {
  const cellOf = (wanted: string) =>
    cells?.[definitions?.findIndex(({ id }) => id === wanted) ?? -1];
  return {
    publicationDate: readLiteralText(cellOf(PUBLICATION_DATE)),
    updateDate: readLiteralText(cellOf(UPDATE_DATE)),
    ...(includeNotes
      ? { datasetMethodologyNotes: readLocalizedNote(cellOf(METHODOLOGY_NOTES)) }
      : {}),
  };
}
