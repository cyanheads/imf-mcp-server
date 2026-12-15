/** World Economic Outlook SDMX metadata shared by current and vintage flows. */

/** WEO's free-text attributes attached to COUNTRY + INDICATOR. */
export const WEO_GROUP_ATTRIBUTES = {
  latest_actual_annual_data: ['LATEST_ACTUAL_ANNUAL_DATA'],
  base_year: ['BASE_YEAR'],
  methodology_notes: ['METHODOLOGY_NOTES'],
} as const;

export type WeoGroupAttribute = keyof typeof WEO_GROUP_ATTRIBUTES;

/** WEO metadata scoped to one series, with notes available on request. */
export interface WeoSeriesAttributes {
  base_year: string | null;
  country_update_date: string | null;
  latest_actual_annual_data: string | null;
  methodology_notes?: string | null;
}

/** The catalog identifies the current release and dated snapshots as IMF.RES flows. */
export function isWeoDataflow(agencyId: string, dataflowId: string): boolean {
  return (
    agencyId === 'IMF.RES' &&
    (dataflowId === 'WEO' || /^WEO_\d{4}_[A-Z]{3}_VINTAGE$/.test(dataflowId))
  );
}

/** IMF emits literal text as a scalar on series and a singleton list at higher levels. */
export function readLiteralText(cell: unknown): string | null {
  const value: unknown = Array.isArray(cell) && cell.length === 1 ? cell[0] : cell;
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}
