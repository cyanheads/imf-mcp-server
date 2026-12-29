/**
 * @fileoverview World Economic Outlook metadata shared by current and vintage flows.
 * @module services/imf-sdmx/weo-attributes
 */

/** Optional details, often published for only one sector. */
const WEO_DETAILS = {
  debt_instruments: ['FISCAL_SECTOR_INSTRUMENTS_INCLUDED_IN_GROSS_AND_NET_DEBT'],
  debt_valuation: ['FISCAL_SECTOR_VALUATION_OF_DEBT'],
  accounting_basis: ['VALUATION'],
  methodology_manual: ['METHODOLOGY'],
  reporting_year: ['START_END_MONTHS_OF_REPORTING_YEAR'],
  historical_data_source: ['HISTORICAL_DATA_SOURCE'],
  projection_basis: ['BASIS_OF_PROJECTIONS'],
  chain_weighted: ['CHAIN_WEIGHTED'],
  harmonized_prices: ['PRICES_SECTOR_HARMONIZED_PRICES'],
  employment_type: ['LABOR_SECTOR_EMPLOYMENT_TYPE'],
  oil_trade_coverage: ['TRADE_SECTOR_OIL_COVERAGE'],
  primary_domestic_currency: ['PRIMARY_DOMESTIC_CURRENCY'],
} as const;

/** WEO's free-text attributes attached to COUNTRY + INDICATOR. */
export const WEO_GROUP_ATTRIBUTES = {
  latest_actual_annual_data: ['LATEST_ACTUAL_ANNUAL_DATA'],
  base_year: ['BASE_YEAR'],
  methodology_notes: ['METHODOLOGY_NOTES'],
  general_government_coverage: ['FISCAL_SECTOR_GENERAL_GOVERNMENT_COMPOSITION'],
  ...WEO_DETAILS,
} as const;

export type WeoGroupAttribute = keyof typeof WEO_GROUP_ATTRIBUTES;

/** WEO metadata scoped to one series, with notes available on request. */
export interface WeoSeriesAttributes extends Partial<Record<keyof typeof WEO_DETAILS, string>> {
  base_year: string | null;
  country_update_date: string | null;
  general_government_coverage?: string;
  latest_actual_annual_data: string | null;
  methodology_notes?: string | null;
}

/** Fields with no placeholder on series that do not publish them. */
export function sparseWeoFields(includeNotes: boolean) {
  const details = includeNotes ? (Object.keys(WEO_DETAILS) as (keyof typeof WEO_DETAILS)[]) : [];
  return ['general_government_coverage', ...details] as const;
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
