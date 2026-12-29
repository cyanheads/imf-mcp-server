/** IMF WEO metadata at the SDMX request and positional-decoding boundary. */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { ImfSdmxService } from '@/services/imf-sdmx/imf-sdmx-service.js';

const SERVICE = new ImfSdmxService(
  {} as AppConfig,
  {} as StorageService,
  'https://example.test/external/sdmx/3.0',
  30_000,
);

const fixture = {
  data: {
    structures: [
      {
        attributes: {
          dataSet: [{ id: 'TITLE' }, { id: 'PUBLICATION_DATE' }, { id: 'UPDATE_DATE' }],
          series: [
            { id: 'UNIT', values: [{ id: 'PT' }] },
            { id: 'COUNTRY_UPDATE_DATE' },
            { id: 'DECIMALS_DISPLAYED', values: [{ id: '3' }] },
          ],
          dimensionGroup: [
            { id: 'BASE_YEAR', relationship: { dimensions: ['INDICATOR', 'COUNTRY'] } },
            { id: 'METHODOLOGY_NOTES', relationship: { dimensions: ['COUNTRY', 'INDICATOR'] } },
            {
              id: 'LATEST_ACTUAL_ANNUAL_DATA',
              relationship: { dimensions: ['COUNTRY', 'INDICATOR'] },
            },
            {
              id: 'FISCAL_SECTOR_GENERAL_GOVERNMENT_COMPOSITION',
              relationship: { dimensions: ['COUNTRY', 'INDICATOR'] },
            },
            { id: 'VALUATION', relationship: { dimensions: ['COUNTRY', 'INDICATOR'] } },
          ],
        },
        dimensions: {
          series: [
            { id: 'COUNTRY', values: [{ id: 'EGY' }, { id: 'ARG' }] },
            { id: 'INDICATOR', values: [{ id: 'PCPIPCH' }] },
            { id: 'FREQUENCY', values: [{ id: 'A' }] },
          ],
          observation: [{ id: 'TIME_PERIOD', values: [{ value: '2025' }] }],
        },
      },
    ],
    dataSets: [
      {
        structure: 0,
        attributes: [
          [{ en: 'World Economic Outlook' }],
          ['2026-10-13T02:00:00Z'],
          ['2026-10-14T09:30:00.5Z'],
        ],
        series: {
          '0:0:0': { attributes: [0, '9/24/2026', 0], observations: { '0': [12] } },
          '1:0:0': { attributes: [0, null, 0], observations: { '0': [31] } },
        },
        dimensionGroupAttributes: {
          ':0::': [['Wrong group'], ['Wrong group'], ['Wrong group']],
          '0:0::': [['FY2018/19'], ['CPI source.\nSecond line.'], ['FY2025/26']],
          '1:0::': [['Other'], [{ en: 'Ambiguous sample' }], ['2025']],
        },
      },
    ],
  },
} as const;

afterEach(() => vi.unstubAllGlobals());

function upstream(body: unknown = fixture) {
  const fetch = vi.fn(async (_url: Parameters<typeof globalThis.fetch>[0]) => Response.json(body));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function read(id = 'WEO', agency = 'IMF.RES', key = 'EGY.PCPIPCH.A') {
  return SERVICE.fetchData(agency, id, '9.0.0', key, '2025', '2027', createMockContext());
}

function readWithNotes(key: string) {
  return SERVICE.fetchData(
    'IMF.RES',
    'WEO',
    '9.0.0',
    key,
    undefined,
    undefined,
    createMockContext(),
    undefined,
    undefined,
    true,
  );
}

it('keeps observation statuses and existing unit and precision for flows outside the WEO family', async () => {
  const fetch = upstream();
  const result = await read('WEO', 'IMF.OTHER');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(result.seriesAttributesByKey['EGY.PCPIPCH.A']).toEqual({
    unit: 'PT',
    scale: null,
    decimals: 3,
  });
  expect(result.observations).toContainEqual({
    series_key: 'EGY.PCPIPCH.A',
    time_period: '2025',
    value: 12,
    status: null,
  });
  // The edition dates are every dataflow's; the per-series metadata stays WEO's.
  expect(result).toMatchObject({
    publicationDate: '2026-10-13T02:00:00Z',
    updateDate: '2026-10-14T09:30:00.5Z',
  });
});

it.each(['WEO', 'WEO_2025_OCT_VINTAGE', 'WEO_2026_APR_VINTAGE'])(
  'requests and attaches the IMF text at the proper level on %s',
  async (id) => {
    const fetch = upstream();
    const result = await read(id);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toContain('attributes=all');
    expect(result).toMatchObject({
      publicationDate: '2026-10-13T02:00:00Z',
      updateDate: '2026-10-14T09:30:00.5Z',
      seriesAttributesByKey: {
        'EGY.PCPIPCH.A': {
          latest_actual_annual_data: 'FY2025/26',
          base_year: 'FY2018/19',
          country_update_date: '9/24/2026',
        },
        'ARG.PCPIPCH.A': {
          latest_actual_annual_data: '2025',
          base_year: 'Other',
          country_update_date: null,
        },
      },
    });
    expect(result.seriesAttributesByKey['EGY.PCPIPCH.A']).not.toHaveProperty('methodology_notes');
    expect(result).not.toHaveProperty('datasetMethodologyNotes');
  },
);

it('preserves sparse WEO text without guessing a sector or converting literal values', async () => {
  const [structure] = fixture.data.structures;
  const [dataset] = fixture.data.dataSets;
  const cells = {
    FISCAL_SECTOR_GENERAL_GOVERNMENT_COMPOSITION: 'Central Government',
    FISCAL_SECTOR_INSTRUMENTS_INCLUDED_IN_GROSS_AND_NET_DEBT: 'Debt securities',
    FISCAL_SECTOR_VALUATION_OF_DEBT: 'Nominal',
    VALUATION: 'Cash',
    METHODOLOGY: 'GFSM 2001',
    START_END_MONTHS_OF_REPORTING_YEAR: 'July/June',
    HISTORICAL_DATA_SOURCE: 'Ministry of Finance',
    BASIS_OF_PROJECTIONS: 'Paragraph one.\nParagraph two.',
    CHAIN_WEIGHTED: 'No',
    PRICES_SECTOR_HARMONIZED_PRICES: 'Yes',
    LABOR_SECTOR_EMPLOYMENT_TYPE: 'Persons',
    TRADE_SECTOR_OIL_COVERAGE: 'Included',
    PRIMARY_DOMESTIC_CURRENCY: 'EGP',
  };
  upstream({
    data: {
      structures: [
        {
          ...structure,
          attributes: {
            ...structure.attributes,
            dimensionGroup: Object.keys(cells).map((id) => ({
              id,
              relationship: { dimensions: ['INDICATOR', 'COUNTRY'] },
            })),
          },
        },
      ],
      dataSets: [
        {
          ...dataset,
          dimensionGroupAttributes: { '0:0::': Object.values(cells).map((text) => [text]) },
        },
      ],
    },
  });
  const result = await readWithNotes('*.PCPIPCH.A');
  expect(result.seriesAttributes).toMatchObject({
    general_government_coverage: 'Central Government',
    debt_instruments: 'Debt securities',
    debt_valuation: 'Nominal',
    accounting_basis: 'Cash',
    methodology_manual: 'GFSM 2001',
    reporting_year: 'July/June',
    historical_data_source: 'Ministry of Finance',
    projection_basis: 'Paragraph one.\nParagraph two.',
    chain_weighted: 'No',
    harmonized_prices: 'Yes',
    employment_type: 'Persons',
    oil_trade_coverage: 'Included',
    primary_domestic_currency: 'EGP',
  });
  expect(result.seriesAttributesByKey['ARG.PCPIPCH.A']).not.toHaveProperty(
    'general_government_coverage',
  );
  const ordinary = await read('WEO_2025_OCT_VINTAGE');
  expect(ordinary.seriesAttributes.general_government_coverage).toBe('Central Government');
  expect(ordinary.seriesAttributes).not.toHaveProperty('chain_weighted');
  expect(ordinary.seriesAttributes).not.toHaveProperty('projection_basis');
});

it('reads a complete opt-in note and reports an ambiguous cell as unknown', async () => {
  upstream();
  const result = await readWithNotes('EGY.PCPIPCH.*');
  expect(result.seriesAttributesByKey['EGY.PCPIPCH.A']?.methodology_notes).toBe(
    'CPI source.\nSecond line.',
  );
  expect(result.seriesAttributesByKey['ARG.PCPIPCH.A']?.methodology_notes).toBeNull();
  // WEO attaches its notes to each country and indicator, so its dataset has none.
  expect(result.datasetMethodologyNotes).toBeNull();
});

it.each([
  { notes: false, probeFails: false },
  { notes: true, probeFails: false },
  { notes: true, probeFails: true },
])(
  'uses one code-joined probe (notes $notes, failed probe $probeFails)',
  async ({ notes, probeFails }) => {
    const [dataset] = fixture.data.dataSets;
    const [structure] = fixture.data.structures;
    const main = {
      data: {
        structures: fixture.data.structures,
        dataSets: [
          {
            ...dataset,
            dimensionGroupAttributes: { ':0::': [[null], null, null] },
          },
        ],
      },
    };
    const probe = {
      data: {
        structures: [
          {
            ...structure,
            dimensions: {
              ...structure.dimensions,
              series: [
                { id: 'COUNTRY', values: [{ id: 'ARG' }, { id: 'EGY' }] },
                ...structure.dimensions.series.slice(1),
              ],
            },
          },
        ],
        dataSets: [
          {
            dimensionGroupAttributes: {
              '0:0::': [['Other'], null, ['2025']],
              '1:0::': [
                ['FY2018/19'],
                ['Recovered note'],
                ['FY2025/26'],
                ['Central Government'],
                ['Cash'],
              ],
            },
          },
        ],
      },
    };
    const fetch = vi.fn(async (url: Parameters<typeof globalThis.fetch>[0]) => {
      const request = new URL(String(url));
      if (!request.searchParams.has('measures')) return Response.json(main);
      return probeFails ? new Response(null, { status: 503 }) : Response.json(probe);
    });
    vi.stubGlobal('fetch', fetch);
    const dsd = vi.spyOn(SERVICE, 'fetchDataflowStructure').mockResolvedValue({
      agencyId: 'IMF.RES',
      dataflowId: 'WEO',
      version: '9.0.0',
      name: 'WEO',
      keyFormat: 'COUNTRY.INDICATOR.FREQUENCY',
      attributeIds: [],
      datasetAttributeIds: [],
      dimensions: [
        { id: 'COUNTRY', name: 'Country', position: 0, codelist: [{ id: 'EGY', name: 'Egypt' }] },
        {
          id: 'INDICATOR',
          name: 'Indicator',
          position: 1,
          codelist: [{ id: 'PCPIPCH', name: 'CPI' }],
        },
        {
          id: 'FREQUENCY',
          name: 'Frequency',
          position: 2,
          codelist: [{ id: 'A', name: 'Annual' }],
        },
      ],
    });
    try {
      const key = 'EGY+ARG.PCPIPCH.A';
      const result = notes ? await readWithNotes(key) : await read('WEO', 'IMF.RES', key);
      expect(fetch).toHaveBeenCalledTimes(2);
      const probeUrl = new URL(String(fetch.mock.calls[1]?.[0]));
      expect(decodeURIComponent(probeUrl.pathname).endsWith('EGY+ARG.PCPIPCH.*')).toBe(true);
      expect(probeUrl.searchParams.toString()).toBe('attributes=series&measures=none');
      expect(result.publicationDate).toBe('2026-10-13T02:00:00Z');
      expect(result.observations).toHaveLength(2);
      const primary = result.seriesAttributesByKey['EGY.PCPIPCH.A'];
      expect(primary?.general_government_coverage).toBe(
        probeFails ? undefined : 'Central Government',
      );
      expect(primary?.accounting_basis).toBe(notes && !probeFails ? 'Cash' : undefined);
      expect(result.seriesAttributesByKey['ARG.PCPIPCH.A']).not.toHaveProperty(
        'general_government_coverage',
      );
      expect(result.seriesAttributesByKey['EGY.PCPIPCH.A']).toMatchObject({
        latest_actual_annual_data: probeFails ? null : 'FY2025/26',
        base_year: probeFails ? null : 'FY2018/19',
        country_update_date: '9/24/2026',
      });
      expect(result.seriesAttributesByKey['ARG.PCPIPCH.A']).toMatchObject({
        latest_actual_annual_data: probeFails ? null : '2025',
        base_year: probeFails ? null : 'Other',
        country_update_date: null,
      });
      if (notes) {
        expect(result.seriesAttributesByKey['EGY.PCPIPCH.A']?.methodology_notes).toBe(
          probeFails ? null : 'Recovered note',
        );
        expect(result.seriesAttributesByKey['ARG.PCPIPCH.A']?.methodology_notes).toBeNull();
      } else {
        expect(result.seriesAttributesByKey['EGY.PCPIPCH.A']).not.toHaveProperty(
          'methodology_notes',
        );
      }
      expect(result.unresolvedAttributes).toEqual(
        probeFails
          ? {
              concepts: [
                'latest_actual_annual_data',
                'base_year',
                'methodology_notes',
                'general_government_coverage',
                'accounting_basis',
              ],
              widenedKey: 'EGY+ARG.PCPIPCH.*',
              widenedDimension: 'FREQUENCY',
            }
          : undefined,
      );
    } finally {
      dsd.mockRestore();
    }
  },
);
