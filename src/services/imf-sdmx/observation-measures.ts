/** @fileoverview SDMX measure slots preceding the positional observation attributes. */
import type { Observation } from './types.js';

/** A decimal or scientific literal must consume the entire cell, including its exponent. */
const DECIMAL = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))(?:[eE]([+-]?\d+))?$/;

/** Shift the published exponent before parsing so binary rounding happens only once. */
export function observationMeasures(
  cells: (string | number | null)[],
  measures: readonly { id: string }[],
  millions: boolean,
): Pick<Observation, 'value' | 'text_value' | 'additional_measures'> {
  const result: Pick<Observation, 'value' | 'text_value' | 'additional_measures'> = { value: null };
  const primary = cells[0];
  if (primary != null && primary !== '') {
    const raw = String(primary);
    const decimal = raw.trim();
    const match = DECIMAL.exec(decimal);
    const value = match && Number(millions ? `${match[1]}e${Number(match[2] ?? 0) + 6}` : decimal);
    if (value !== null && Number.isFinite(value)) result.value = value;
    else result.text_value = raw;
  }
  if (measures.length <= 1) return result;
  const additional: Record<string, string> = Object.create(null);
  for (const [i, { id }] of measures.entries()) {
    const cell = cells[i];
    if (i === 0 || cell == null || cell === '') continue;
    additional[id] = String(cell);
    result.additional_measures = additional;
  }
  return result;
}
