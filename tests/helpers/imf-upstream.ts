/**
 * @fileoverview A stubbed IMF portal behind the real `fetch` call sites, and COFER
 * fixtures trimmed from its live responses (2026-12-15), for tests that run the
 * service's own retry, status-mapping, and decoding.
 * @module tests/helpers/imf-upstream
 */

import { vi } from 'vitest';

/** Which read of the service a request belongs to. */
export type UpstreamRoute = 'catalog' | 'structure' | 'data' | 'probe' | 'availability';

/** Answers the `nth` request (from 1) on its route. */
export type UpstreamAnswer = (
  url: URL,
  nth: number,
  init: RequestInit | undefined,
) => Response | Promise<Response>;

/** A 200 carrying `body` as JSON, whatever was asked. */
export const answerJson =
  (body: unknown): UpstreamAnswer =>
  () =>
    Response.json(body);

function routeOf(url: URL): UpstreamRoute {
  if (url.pathname.includes('/availableconstraint/')) return 'availability';
  if (url.pathname.endsWith('/structure/dataflow')) return 'catalog';
  if (url.pathname.includes('/structure/')) return 'structure';
  return url.searchParams.get('measures') === 'none' ? 'probe' : 'data';
}

/**
 * Stubs the global `fetch` with one answer per route; a request on a route
 * without one is rejected. Undo with `vi.unstubAllGlobals()`.
 *
 * @returns The raw URLs received, per route, in order.
 */
export function stubUpstream(
  answers: Partial<Record<UpstreamRoute, UpstreamAnswer>>,
): Record<UpstreamRoute, string[]> {
  const received: Record<UpstreamRoute, string[]> = {
    catalog: [],
    structure: [],
    data: [],
    probe: [],
    availability: [],
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const raw = input instanceof Request ? input.url : String(input);
      const url = new URL(raw);
      const route = routeOf(url);
      received[route].push(raw);
      const answer = answers[route];
      if (!answer) throw new Error(`unexpected ${route} request: ${raw}`);
      return answer(url, received[route].length, init);
    }),
  );
  return received;
}

/** Ids in `DSD_COFER`'s `attributeList.attributes`, in its order. */
export const COFER_ATTRIBUTE_IDS = [
  'SCALE',
  'PRECISION',
  'DECIMALS_DISPLAYED',
  'FUNCTIONAL_CAT',
  'CURRENCY',
  'ACCOUNTING_ENTRY',
  'VALUATION',
  'TRANSFORMATION',
  'UNIT',
  'DERIVATION_TYPE',
  'OVERLAP',
  'STATUS',
];

/** An excerpt of the note COFER attaches to the dataset, line breaks and quotes included. */
export const COFER_NOTE =
  'The COFER database has been changed and updated several times.\n \nStarting in 2025Q3, with revisions back to 2000Q1, the IMF eliminated the “unallocated” portion of the COFER dataset to provide a complete currency composition—expressed in both dollars and shares.';

/** One `metadataAttributeUsages` entry: an attribute and what its values attach to. */
export const usage = (id: string, attributeRelationship: Record<string, unknown>) => ({
  annotations: [],
  metadataAttributeReference: id,
  attributeRelationship,
});

/** The usages of `DSD_COFER` that cover each relationship it declares. */
export const COFER_USAGES = [
  usage('DOI', { none: {} }),
  usage('TOPIC', { dimensions: ['INDICATOR', 'FXR_CURRENCY', 'TYPE_OF_TRANSFORMATION'] }),
  usage('PUBLICATION_DATE', { none: {} }),
  usage('UPDATE_DATE', { none: {} }),
  usage('METHODOLOGY_NOTES', { none: {} }),
  usage('SOURCE', { observation: {} }),
];

export const COFER_CATALOG = {
  data: {
    dataflows: [
      {
        id: 'COFER',
        agencyID: 'IMF.STA',
        version: '7.0.1',
        names: { en: 'Currency Composition of Official Foreign Exchange Reserves (COFER)' },
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=IMF.STA:DSD_COFER(7.0+.0)',
      },
    ],
  },
};

const COFER_DIMENSIONS: Array<[string, string]> = [
  ['COUNTRY', 'G001'],
  ['INDICATOR', 'AFXRA'],
  ['FXR_CURRENCY', 'CI_USD'],
  ['TYPE_OF_TRANSFORMATION', 'SHRO_PT'],
  ['FREQUENCY', 'Q'],
];

/** A structure response for COFER, declaring the given attributes and usages. */
export const coferStructure = (attributeList: {
  attributes?: string[];
  metadataAttributeUsages?: Array<ReturnType<typeof usage>>;
}) => ({
  data: {
    dataStructures: [
      {
        id: 'DSD_COFER',
        agencyID: 'IMF.STA',
        version: '7.0.0',
        names: { en: 'COFER' },
        dataStructureComponents: {
          attributeList: {
            ...attributeList,
            ...(attributeList.attributes
              ? { attributes: attributeList.attributes.map((id) => ({ id })) }
              : {}),
          },
          dimensionList: {
            dimensions: COFER_DIMENSIONS.map(([id], position) => ({ id, position })),
          },
        },
      },
    ],
    codelists: COFER_DIMENSIONS.map(([id, code]) => ({
      id: `CL_${id}`,
      agencyID: 'IMF.STA',
      version: '1.0.0',
      codes: [{ id: code, names: { en: code } }],
    })),
  },
});

/** COFER's own structure, as the portal publishes it. */
export const COFER_STRUCTURE = coferStructure({
  attributes: COFER_ATTRIBUTE_IDS,
  metadataAttributeUsages: COFER_USAGES,
});

export const COFER_KEY = 'G001.AFXRA.CI_USD.SHRO_PT.Q';

/** The dataset cells COFER publishes. */
export const COFER_RELEASE: Record<string, unknown> = {
  PUBLICATION_DATE: ['2026-09-30T13:00:00Z'],
  UPDATE_DATE: ['2026-09-30T13:00:00.123456789Z'],
  METHODOLOGY_NOTES: [{ en: COFER_NOTE }],
};

/**
 * COFER's data answer. As on the portal, a dataset attribute is in it only when
 * the request's `attributes` names it.
 */
export const answerCofer =
  (release: Record<string, unknown> = COFER_RELEASE): UpstreamAnswer =>
  (url) => {
    const named = (url.searchParams.get('attributes') ?? '').split(',');
    const dataSet = Object.keys(release).filter((id) => named.includes(id));
    return Response.json({
      data: {
        dataSets: [
          {
            structure: 0,
            action: 'Replace',
            ...(dataSet.length > 0 ? { attributes: dataSet.map((id) => release[id]) } : {}),
            series: {
              '0:0:0:0:0': {
                attributes: [0],
                observations: {
                  '0': ['56.8', null],
                  '1': ['56.9453430175781', null],
                },
              },
            },
            dimensionGroupAttributes: { ':::0::': [0] },
          },
        ],
        structures: [
          {
            attributes: {
              ...(dataSet.length > 0
                ? { dataSet: dataSet.map((id) => ({ id, relationship: { dataflow: {} } })) }
                : {}),
              dimensionGroup: [
                {
                  id: 'UNIT',
                  relationship: { dimensions: ['TYPE_OF_TRANSFORMATION'] },
                  values: [{ id: 'PT' }],
                },
              ],
              series: [{ id: 'SCALE', values: [{ id: '0' }] }],
              observation: [{ id: 'STATUS' }],
            },
            dimensions: {
              series: COFER_DIMENSIONS.map(([id, code]) => ({ id, values: [{ id: code }] })),
              observation: [
                { id: 'TIME_PERIOD', values: [{ value: '2025-Q1' }, { value: '2025-Q2' }] },
              ],
            },
          },
        ],
      },
    });
  };

/** The portal's HTTP 400 for an `attributes` id its current structure lacks. */
export const answerUnknownAttribute: UpstreamAnswer = () =>
  Response.json(
    {
      status: 400,
      code: 40000,
      message:
        "'UPDATE_DATE' attributeId cannot be found in dsd. dsdUrn: urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=IMF.STA:DSD_COFER(7.0.0)",
      devMessage: null,
      details: {},
    },
    { status: 400 },
  );
