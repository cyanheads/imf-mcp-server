/**
 * @fileoverview IMF codelist labels for the literal keys of selected series.
 * @module mcp-server/series-code-labels
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { Dimension } from '@/services/imf-sdmx/types.js';

/** The public lookup row used by both the result and the staged lookup table. */
export const codeLabelSchema = z
  .object({
    dimension: z.string().describe('Dimension ID at this position in the series key.'),
    code: z.string().describe('Literal code returned by IMF for this dimension.'),
    name: z.string().nullable().describe('IMF English codelist name, or null when unavailable.'),
  })
  .describe('An IMF codelist entry belonging to a selected series.');

/** Return distinct dimension/code pairs in DSD order, with codes in first-seen order. */
export function seriesCodeLabels(
  seriesKeys: readonly string[],
  dimensions: readonly Dimension[],
): Array<z.infer<typeof codeLabelSchema>> {
  const keys = seriesKeys.map((seriesKey) => seriesKey.split('.'));
  return dimensions.flatMap((dimension, index) => {
    const names = new Map(
      dimension.codelist.map(({ id, name, nameIsFallback }) => [id, nameIsFallback ? null : name]),
    );
    const codes = new Set(
      keys.map((key) => key[index]).filter((code): code is string => Boolean(code)),
    );
    return [...codes].map((code) => ({
      dimension: dimension.id,
      code,
      name: names.get(code) ?? null,
    }));
  });
}
