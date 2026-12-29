/**
 * @fileoverview Tests for ImfSdmxService — DSD resolution via the dataflow's own
 * `structure` URN, codelist resolution across all three reference paths, dimension
 * labels from the concept schemes, the dataflow-vs-DSD identity merge, the
 * availability-constraint parse, and per-series attribute decoding. Covers #10
 * (codelists resolve for ER's suffixed
 * DSD_ER_PUB and IIP's shared DSD_BOP), #12 (the flow's own name/version/agency
 * are preserved; the DSD's version/id are exposed additively), #15 (attributes
 * are keyed per series, and coded attributes are resolved rather than read as
 * their index), #20 (dimensions
 * whose codelist no naming convention can name), #26 (per-dimension code listing
 * capped, with the pre-cap count preserved), #28 (dimension labels), #30 (a
 * shared DSD does not hand one flow another flow's description), #32 (unit,
 * scale, and precision decode the same whichever of the portal's ids name them),
 * #33 (an attribute declared against a subset of the series key resolves from
 * the dimension group covering each series), #34 (a group the portal empties
 * because the key combines codes with `+` on a dimension it is declared against
 * is recovered by one bounded attributes-only request under a wildcard key —
 * and every other key shape, including the many dataflows that declare a unit
 * and publish none, still costs exactly one request), #57 (an observation's
 * STATUS resolves through its `values` when coded and as the inline literal
 * when not), and #62 (a group probe that fails before its response is read
 * reports the concepts it left null, while one that answered empty does not).
 *
 * Fixtures are modeled on the live api.imf.org SDMX 3.0 response shapes: dataflow
 * `structure` is a URN string; `localRepresentation.enumeration` is a Codelist URN
 * string on ESTAT/IAEG-SDGs structures and absent on IMF-authored ones, which cite
 * the codelist from the concept's `coreRepresentation` instead; URN versions carry
 * a `+` wildcard and routinely trail the shipped codelist's patch.
 *
 * The ER/IIP fixtures deliberately ship NO concept schemes — they are the guard
 * that the IMF naming convention still resolves for structures neither URN covers.
 * The GS_ED fixture is the opposite guard: both paths resolve and they disagree,
 * so it pins the URN ahead of the convention.
 *
 * @module tests/services/imf-sdmx/imf-sdmx-service.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchWithTimeout } = vi.hoisted(() => ({ fetchWithTimeout: vi.fn() }));
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return { ...actual, fetchWithTimeout };
});

import { ImfSdmxService } from '@/services/imf-sdmx/imf-sdmx-service.js';
import type { SdmxAttributeDef } from '@/services/imf-sdmx/types.js';
import {
  answerCofer,
  answerJson,
  answerUnknownAttribute,
  COFER_ATTRIBUTE_IDS,
  COFER_CATALOG,
  COFER_KEY,
  COFER_NOTE,
  COFER_RELEASE,
  COFER_STRUCTURE,
  coferStructure,
  stubUpstream,
  type UpstreamAnswer,
  usage,
} from '../../helpers/imf-upstream.js';

// --- Fixtures (real api.imf.org SDMX 3.0 shapes) --------------------------------

/** The real 10 INDICATOR codes from CL_ER_INDICATOR_PUB (IMF.STA v1.0.0). */
const ER_INDICATOR_CODES = [
  { id: 'ECU_XDC', names: { en: 'ECU per domestic currency' } },
  { id: 'EUR_XDC', names: { en: 'Euros per domestic currency' } },
  { id: 'XDC_ECU', names: { en: 'Domestic currency per ECU' } },
  { id: 'XDC_EUR', names: { en: 'Domestic currency per Euro' } },
  { id: 'XDC_XDR', names: { en: 'Domestic currency per SDR' } },
  { id: 'XDC_USD', names: { en: 'Domestic currency per US Dollar' } },
  { id: 'XDR_XDC', names: { en: 'SDR per domestic currency' } },
  { id: 'XDR_USD', names: { en: 'SDR per US Dollar' } },
  { id: 'USD_XDC', names: { en: 'US Dollar per domestic currency' } },
  { id: 'USD_XDR', names: { en: 'US Dollar per SDR' } },
];

/** CL_BOP_INDICATOR carries 979 codes live; the shape (id + names.en) is real. */
const BOP_INDICATOR_CODES = Array.from({ length: 979 }, (_, i) => ({
  id: `BOP_IND_${i}`,
  names: { en: `BOP indicator ${i}` },
}));

/**
 * The three flows sharing DSD_BOP live carry distinct descriptions, and the DSD
 * itself ships none — so whichever flow the structure payload happens to list
 * first is the one whose description leaks onto the other two (#30).
 */
const IIP_DESCRIPTION =
  'The International Investment Position (IIP) is a statistical statement that shows at a point in time the value of financial assets of residents of an economy that are claims on nonresidents.';
const BOP_DESCRIPTION =
  'The Balance of Payments (BOP) is a statistical statement that summarizes transactions between residents and nonresidents during a period.';
const SPE_DESCRIPTION =
  'Special Purpose Entities (SPEs) dataset provides detailed information on cross-border positions of resident SPEs.';

/**
 * Some DSDs do publish a description of their own (`DSD_FM`, `DSD_ED`, `DSD_EQ`
 * live). CTOT is the fixture where the flow and its DSD both carry one and the
 * two differ, which is the only arrangement in which the precedence between them
 * is observable at all.
 */
const CTOT_FLOW_DESCRIPTION =
  "The Commodity Terms of Trade (CTOT) dataset measures the windfall gains and losses of income associated with changes in world prices of a country's commodity exports and imports.";
const CTOT_DSD_DESCRIPTION = 'Data Structure Definition for Commodity Terms of Trade.';

const DATAFLOW_LIST = {
  data: {
    dataflows: [
      {
        // Constructed inversion of the live shape (where the ER flow carries the
        // description and DSD_ER_PUB carries none) so the fallback branch — flow
        // has none, structure does — is exercised at all (#30).
        id: 'ER',
        agencyID: 'IMF.STA',
        version: '4.0.1',
        names: { en: 'Exchange Rates (ER)' },
        // Suffixed DSD, versioned independently of the flow (flow 4.0.1 / DSD 4.0.0).
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=IMF.STA:DSD_ER_PUB(4.0+.0)',
      },
      {
        id: 'IIP',
        agencyID: 'IMF.STA',
        version: '13.0.0',
        names: { en: 'International Investment Position (IIP)' },
        descriptions: { en: IIP_DESCRIPTION },
        // IIP legitimately reuses the shared Balance of Payments structure.
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=IMF.STA:DSD_BOP(24.0+.0)',
      },
      {
        id: 'BOP',
        agencyID: 'IMF.STA',
        version: '21.0.0',
        names: { en: 'Balance of Payments (BOP)' },
        descriptions: { en: BOP_DESCRIPTION },
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=IMF.STA:DSD_BOP(24.0+.0)',
      },
      {
        id: 'SPE',
        agencyID: 'IMF.STA',
        version: '13.0.0',
        names: { en: 'Special Purpose Entities (SPEs)' },
        descriptions: { en: SPE_DESCRIPTION },
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=IMF.STA:DSD_BOP(24.0+.0)',
      },
      {
        // Shares DSD_BOP and publishes no description of its own. Neither it nor
        // the DSD has one, so there is nothing to report — and the siblings the
        // payload lists are not a substitute (#30).
        id: 'BOPQ',
        agencyID: 'IMF.STA',
        version: '2.0.0',
        names: { en: 'Balance of Payments, Quarterly (BOPQ)' },
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=IMF.STA:DSD_BOP(24.0+.0)',
      },
      {
        // No `structure` URN — forces the dataflow-endpoint fallback path.
        id: 'NOURN',
        agencyID: 'IMF.STA',
        version: '1.0.0',
        names: { en: 'No URN Flow' },
      },
      {
        // URN points to a DSD id that returns HTTP 204 — exercises the
        // non-retryable short-circuit + fallback.
        id: 'MISS',
        agencyID: 'IMF.STA',
        version: '2.0.0',
        names: { en: 'Missing DSD Flow' },
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=IMF.STA:DSD_MISSING(9.0+.0)',
      },
      {
        // ESTAT-authored structure — dimensions carry a string enumeration URN.
        id: 'NA_MAIN',
        agencyID: 'IMF.STA',
        version: '1.0.0',
        names: { en: 'National Accounts Main Aggregates' },
        structure: 'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=ESTAT:NA_MAIN(2.1.0)',
      },
      {
        // IMF-authored structure — no localRepresentation anywhere; the codelist
        // reference lives on the concept.
        id: 'CTOT',
        agencyID: 'IMF.RES',
        version: '5.0.1',
        names: { en: 'Commodity Terms of Trade (CTOT)' },
        // Its DSD publishes a description too, and a different one — the only
        // shape in which the flow-over-structure precedence is observable (#30).
        descriptions: { en: CTOT_FLOW_DESCRIPTION },
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=IMF.RES:DSD_CTOT(6.0+.0)',
      },
      {
        id: 'LS',
        agencyID: 'IMF.STA',
        version: '9.0.0',
        names: { en: 'Labor Statistics (LS)' },
        structure: 'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=IMF.STA:DSD_LS(9.0+.0)',
      },
      {
        id: 'DIP',
        agencyID: 'IMF.STA',
        version: '12.0.1',
        names: { en: 'Direct Investment Positions (DIP)' },
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=IMF.STA:DSD_DIP(13.0+.0)',
      },
      {
        // Both a convention-named and a URN-named codelist ship for the same
        // dimension, so the two resolution paths disagree — this flow pins which wins.
        id: 'GS_ED',
        agencyID: 'IMF.STA',
        version: '2.0.0',
        names: { en: 'Gender Statistics: Education (GS_ED)' },
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=IMF.STA:DSD_GS_ED(2.0+.0)',
      },
    ],
  },
};

/** The one description DSD_ER_PUB publishes for itself — ER's flow entry has none. */
const ER_DSD_DESCRIPTION = 'Bilateral and effective exchange rate structure.';

/** DSD_ER_PUB — suffixed DSD; INDICATOR codelist carries the `_PUB` suffix. */
const ER_DSD = {
  data: {
    dataStructures: [
      {
        id: 'DSD_ER_PUB',
        agencyID: 'IMF.STA',
        version: '4.0.0',
        names: { en: 'Exchange Rates (ER)' },
        descriptions: { en: ER_DSD_DESCRIPTION },
        dataStructureComponents: {
          dimensionList: {
            dimensions: [
              {
                id: 'COUNTRY',
                position: 0,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=IMF.STA:CS_ER_PUB(5.0+.0).COUNTRY',
              },
              {
                id: 'INDICATOR',
                position: 1,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=IMF.STA:CS_ER_PUB(5.0+.0).INDICATOR',
              },
              {
                // Dimension id FREQUENCY but concept id FREQ — resolves via concept.
                id: 'FREQUENCY',
                position: 3,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=IMF:CS_MASTER_SYSTEM(1.0).FREQ',
              },
            ],
          },
        },
      },
    ],
    codelists: [
      {
        id: 'CL_ER_INDICATOR_PUB',
        agencyID: 'IMF.STA',
        version: '1.0.0',
        codes: ER_INDICATOR_CODES,
      },
      {
        id: 'CL_ER_COUNTRY_PUB',
        agencyID: 'IMF.STA',
        version: '1.0.0',
        codes: [
          { id: 'USA', names: { en: 'United States' } },
          { id: 'GBR', names: { en: 'United Kingdom' } },
        ],
      },
      {
        id: 'CL_FREQ',
        agencyID: 'IMF.STA',
        version: '1.0.0',
        codes: [
          { id: 'A', names: { en: 'Annual' } },
          { id: 'M', names: { en: 'Monthly' } },
        ],
      },
    ],
  },
};

/**
 * DSD_BOP — shared structure; note NO CL_IIP_INDICATOR exists, only CL_BOP_INDICATOR.
 * Ships no `descriptions` of its own and, as `?references=all` does live, lists every
 * flow that references it — IIP first, which is the sibling whose description used to
 * be handed to BOP and SPE (#30). The portal does not hold that order stable.
 */
const BOP_DSD = {
  data: {
    dataflows: [
      { id: 'IIP', agencyID: 'IMF.STA', version: '13.0.0', descriptions: { en: IIP_DESCRIPTION } },
      { id: 'BOP', agencyID: 'IMF.STA', version: '21.0.0', descriptions: { en: BOP_DESCRIPTION } },
      { id: 'SPE', agencyID: 'IMF.STA', version: '13.0.0', descriptions: { en: SPE_DESCRIPTION } },
    ],
    dataStructures: [
      {
        id: 'DSD_BOP',
        agencyID: 'IMF.STA',
        version: '24.0.0',
        names: { en: 'Balance of Payments (BOP)' },
        dataStructureComponents: {
          dimensionList: {
            dimensions: [
              {
                id: 'COUNTRY',
                position: 0,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=IMF.STA:CS_BOP(1.0).COUNTRY',
              },
              {
                id: 'INDICATOR',
                position: 2,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=IMF.STA:CS_BOP(1.0).INDICATOR',
              },
              {
                id: 'FREQUENCY',
                position: 4,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=IMF:CS_MASTER_SYSTEM(1.0).FREQ',
              },
            ],
          },
        },
      },
    ],
    codelists: [
      {
        id: 'CL_BOP_INDICATOR',
        agencyID: 'IMF.STA',
        version: '10.0.0',
        codes: BOP_INDICATOR_CODES,
      },
      {
        id: 'CL_COUNTRY',
        agencyID: 'IMF.STA',
        version: '1.0.0',
        codes: [{ id: 'USA', names: { en: 'United States' } }],
      },
      {
        id: 'CL_FREQ',
        agencyID: 'IMF.STA',
        version: '1.0.0',
        codes: [{ id: 'A', names: { en: 'Annual' } }],
      },
    ],
  },
};

/**
 * NA_MAIN — ESTAT-authored. Every dimension carries a string `localRepresentation.
 * enumeration` Codelist URN, and REF_AREA/COUNTERPART_AREA both point at the same
 * CL_AREA. No codelist here is named CL_NA_MAIN_* or CL_REF_AREA, so the naming
 * convention cannot reach any of them.
 */
const NA_MAIN_DSD = {
  data: {
    dataStructures: [
      {
        id: 'NA_MAIN',
        agencyID: 'ESTAT',
        version: '2.1.0',
        names: { en: 'National accounts main aggregates' },
        dataStructureComponents: {
          dimensionList: {
            dimensions: [
              {
                id: 'REF_AREA',
                position: 2,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=ESTAT:CS_NA(1.17.0).REF_AREA',
                localRepresentation: {
                  enumeration: 'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=IMF:CL_AREA(1.17.0)',
                },
              },
              {
                id: 'COUNTERPART_AREA',
                position: 3,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=ESTAT:CS_NA(1.17.0).COUNTERPART_AREA',
                localRepresentation: {
                  enumeration: 'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=IMF:CL_AREA(1.17.0)',
                },
              },
              {
                id: 'STO',
                position: 7,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=ESTAT:CS_NA(1.17.0).STO',
                localRepresentation: {
                  enumeration:
                    'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=ESTAT:CL_NA_STO(1.16.0)',
                },
              },
            ],
          },
        },
      },
    ],
    codelists: [
      {
        id: 'CL_AREA',
        agencyID: 'IMF',
        version: '1.17.0',
        codes: [
          { id: 'USA', names: { en: 'United States' } },
          { id: 'W0', names: { en: 'World' } },
        ],
      },
      {
        id: 'CL_NA_STO',
        agencyID: 'ESTAT',
        version: '1.16.0',
        codes: [{ id: 'B1GQ', names: { en: 'Gross domestic product at market prices' } }],
      },
    ],
    conceptSchemes: [
      {
        id: 'CS_NA',
        agencyID: 'ESTAT',
        version: '1.17.0',
        concepts: [
          { id: 'REF_AREA', name: 'Reference area', names: { en: 'Reference area' } },
          { id: 'COUNTERPART_AREA', name: 'Counterpart area', names: { en: 'Counterpart area' } },
          {
            id: 'STO',
            name: 'Stocks, Transactions, Other Flows',
            names: { en: 'Stocks, Transactions, Other Flows' },
          },
        ],
      },
    ],
  },
};

/**
 * DSD_CTOT — IMF-authored. No dimension carries `localRepresentation`; the codelist
 * reference is the concept's `coreRepresentation.enumeration`. Two shapes the naming
 * convention misses: WGT_TYPE (codelist token is WEIGHT_TYPE, not the dimension id)
 * and INDICATOR (URN cites 2.0.0, shipped at 2.0.1 — the version key must widen).
 */
const CTOT_DSD = {
  data: {
    dataStructures: [
      {
        id: 'DSD_CTOT',
        agencyID: 'IMF.RES',
        version: '6.0.0',
        names: { en: 'Commodity Terms of Trade (CTOT)' },
        descriptions: { en: CTOT_DSD_DESCRIPTION },
        dataStructureComponents: {
          dimensionList: {
            dimensions: [
              {
                id: 'INDICATOR',
                position: 1,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=IMF.RES:CS_CTOT(4.0+.0).INDICATOR',
              },
              {
                id: 'WGT_TYPE',
                position: 2,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=IMF.RES:CS_CTOT(4.0+.0).WGT_TYPE',
              },
              {
                // No concept ships for this dimension — label falls back to the id.
                id: 'FREQUENCY',
                position: 3,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=IMF:CS_MASTER_SYSTEM(1.0+.0).FREQ',
              },
            ],
          },
        },
      },
    ],
    codelists: [
      {
        // Shipped a patch ahead of the version the concept URN cites.
        id: 'CL_CTOT_INDICATOR',
        agencyID: 'IMF.RES',
        version: '2.0.1',
        codes: [{ id: 'XCTOT', names: { en: 'Commodity terms of trade index' } }],
      },
      {
        id: 'CL_CTOT_WEIGHT_TYPE',
        agencyID: 'IMF.RES',
        version: '1.0.0',
        codes: [
          { id: 'FIXED', names: { en: 'Fixed weights' } },
          { id: 'ROLLING', names: { en: 'Rolling weights' } },
        ],
      },
      {
        id: 'CL_FREQ',
        agencyID: 'IMF',
        version: '1.2.0',
        codes: [{ id: 'A', names: { en: 'Annual' } }],
      },
    ],
    conceptSchemes: [
      {
        id: 'CS_CTOT',
        agencyID: 'IMF.RES',
        version: '4.0.0',
        concepts: [
          {
            id: 'INDICATOR',
            name: 'Indicator',
            names: { en: 'Indicator' },
            coreRepresentation: {
              enumeration:
                'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=IMF.RES:CL_CTOT_INDICATOR(2.0+.0)',
            },
          },
          {
            id: 'WGT_TYPE',
            name: 'Weight Type',
            names: { en: 'Weight Type' },
            coreRepresentation: {
              enumeration:
                'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=IMF.RES:CL_CTOT_WEIGHT_TYPE(1.0+.0)',
            },
          },
        ],
      },
    ],
  },
};

/**
 * DSD_LS — the upstream casing typo. The shipped codelist is
 * `CL_LS_TYPE_OF_TRANSFORMAtION`; a case-sensitive convention lookup built from the
 * dimension id yields `CL_LS_TYPE_OF_TRANSFORMATION` and misses. The concept URN
 * cites the typo verbatim, so no case-insensitive keying is needed to resolve it.
 */
const LS_DSD = {
  data: {
    dataStructures: [
      {
        id: 'DSD_LS',
        agencyID: 'IMF.STA',
        version: '9.0.0',
        names: { en: 'Labor Statistics (LS)' },
        dataStructureComponents: {
          dimensionList: {
            dimensions: [
              {
                id: 'TYPE_OF_TRANSFORMATION',
                position: 2,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=IMF.STA:CS_LS(1.0+.0).TYPE_OF_TRANSFORMATION',
              },
            ],
          },
        },
      },
    ],
    codelists: [
      {
        id: 'CL_LS_TYPE_OF_TRANSFORMAtION',
        agencyID: 'IMF.STA',
        version: '1.0.1',
        codes: [{ id: 'IX', names: { en: 'Index' } }],
      },
    ],
    conceptSchemes: [
      {
        id: 'CS_LS',
        agencyID: 'IMF.STA',
        version: '1.0.0',
        concepts: [
          {
            id: 'TYPE_OF_TRANSFORMATION',
            name: 'Type of transformations',
            names: { en: 'Type of transformations' },
            coreRepresentation: {
              enumeration:
                'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=IMF.STA:CL_LS_TYPE_OF_TRANSFORMAtION(1.0+.0)',
            },
          },
        ],
      },
    ],
  },
};

/**
 * DSD_DIP — a counterpart dimension that reuses the primary codelist. No
 * `CL_DIP_COUNTERPART_COUNTRY` exists, so the convention has nothing to find;
 * both COUNTRY and COUNTERPART_COUNTRY cite `CL_DIP_COUNTRY`.
 */
const DIP_DSD = {
  data: {
    dataStructures: [
      {
        id: 'DSD_DIP',
        agencyID: 'IMF.STA',
        version: '13.0.0',
        names: { en: 'Direct Investment Positions (DIP)' },
        dataStructureComponents: {
          dimensionList: {
            dimensions: [
              {
                id: 'COUNTRY',
                position: 0,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=IMF.STA:CS_DIP(1.0+.0).COUNTRY',
              },
              {
                id: 'COUNTERPART_COUNTRY',
                position: 3,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=IMF.STA:CS_DIP(1.0+.0).COUNTERPART_COUNTRY',
              },
            ],
          },
        },
      },
    ],
    codelists: [
      {
        id: 'CL_DIP_COUNTRY',
        agencyID: 'IMF.STA',
        version: '3.0.0',
        codes: [
          { id: 'USA', names: { en: 'United States' } },
          { id: 'JPN', names: { en: 'Japan' } },
        ],
      },
    ],
    conceptSchemes: [
      {
        id: 'CS_DIP',
        agencyID: 'IMF.STA',
        version: '1.0.0',
        concepts: [
          {
            id: 'COUNTRY',
            name: 'Country',
            names: { en: 'Country' },
            coreRepresentation: {
              enumeration:
                'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=IMF.STA:CL_DIP_COUNTRY(3.0+.0)',
            },
          },
          {
            id: 'COUNTERPART_COUNTRY',
            name: 'Counterpart Country',
            names: { en: 'Counterpart Country' },
            coreRepresentation: {
              enumeration:
                'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=IMF.STA:CL_DIP_COUNTRY(3.0+.0)',
            },
          },
        ],
      },
    ],
  },
};

/**
 * DSD_GS_ED — the shape where the two resolution paths disagree, modeled on the
 * live Gender Statistics structures. `CL_GENDER` ships and the naming convention
 * finds it via `CL_<DIM>`; the concept URN names `CL_SEX` instead, and `CL_SEX`
 * is the codelist whose codes the flow's data actually uses. Ordering the URN
 * ahead of the convention is what picks the right one — swap the two and this
 * dimension silently resolves a 3-code superset the data never emits.
 */
const GS_ED_DSD = {
  data: {
    dataStructures: [
      {
        id: 'DSD_GS_ED',
        agencyID: 'IMF.STA',
        version: '2.0.0',
        names: { en: 'Gender Statistics: Education (GS_ED)' },
        dataStructureComponents: {
          dimensionList: {
            dimensions: [
              {
                id: 'GENDER',
                position: 4,
                conceptIdentity:
                  'urn:sdmx:org.sdmx.infomodel.conceptscheme.Concept=IMF.STA:CS_GS(1.0+.0).GENDER',
              },
            ],
          },
        },
      },
    ],
    codelists: [
      {
        // What the naming convention reaches — a wider set including gender
        // identities that carry no observations.
        id: 'CL_GENDER',
        agencyID: 'IMF',
        version: '1.0.0',
        codes: [
          { id: 'M', names: { en: 'Male' } },
          { id: 'W', names: { en: 'Woman' } },
          { id: 'NB', names: { en: 'Non-binary' } },
        ],
      },
      {
        // What the concept URN names, and what the data uses.
        id: 'CL_SEX',
        agencyID: 'IMF',
        version: '1.1.0',
        codes: [
          { id: 'F', names: { en: 'Female' } },
          { id: 'M', names: { en: 'Male' } },
          { id: '_T', names: { en: 'Total' } },
        ],
      },
    ],
    conceptSchemes: [
      {
        id: 'CS_GS',
        agencyID: 'IMF.STA',
        version: '1.0.0',
        concepts: [
          {
            id: 'GENDER',
            names: { en: 'Gender' },
            coreRepresentation: {
              enumeration: 'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=IMF:CL_SEX(1.0+.0)',
            },
          },
        ],
      },
    ],
  },
};

/** Fallback (dataflow endpoint, references=all) responses — flow + its DSD inline. */
const NOURN_FALLBACK = {
  data: {
    dataflows: [
      { id: 'NOURN', agencyID: 'IMF.STA', version: '1.0.0', names: { en: 'No URN Flow' } },
    ],
    dataStructures: BOP_DSD.data.dataStructures,
    codelists: BOP_DSD.data.codelists,
  },
};
const MISS_FALLBACK = {
  data: {
    dataflows: [
      { id: 'MISS', agencyID: 'IMF.STA', version: '2.0.0', names: { en: 'Missing DSD Flow' } },
    ],
    dataStructures: BOP_DSD.data.dataStructures,
    codelists: BOP_DSD.data.codelists,
  },
};

// --- Mock fetch router ----------------------------------------------------------

const mkResp = (status: number, body: unknown) => ({
  status,
  ok: status >= 200 && status < 300,
  text: () => Promise.resolve(body == null ? '' : JSON.stringify(body)),
});

function route(url: string) {
  // Primary DSD fetch: /structure/datastructure/{agency}/{dsdId}/{version}
  if (url.includes('/structure/datastructure/')) {
    if (url.includes('DSD_ER_PUB')) return mkResp(200, ER_DSD);
    if (url.includes('DSD_BOP')) return mkResp(200, BOP_DSD);
    if (url.includes('NA_MAIN')) return mkResp(200, NA_MAIN_DSD);
    if (url.includes('DSD_CTOT')) return mkResp(200, CTOT_DSD);
    if (url.includes('DSD_LS')) return mkResp(200, LS_DSD);
    if (url.includes('DSD_DIP')) return mkResp(200, DIP_DSD);
    if (url.includes('DSD_GS_ED')) return mkResp(200, GS_ED_DSD);
    return mkResp(204, null); // e.g. DSD_MISSING — definitive miss
  }
  // Fallback: /structure/dataflow/{agency}/{flow}/{version}
  const fb = /\/structure\/dataflow\/[^/]+\/([^/]+)\//.exec(url);
  if (fb) {
    if (fb[1] === 'NOURN') return mkResp(200, NOURN_FALLBACK);
    if (fb[1] === 'MISS') return mkResp(200, MISS_FALLBACK);
    return mkResp(204, null);
  }
  // Dataflow list: /structure/dataflow
  if (url.includes('/structure/dataflow')) return mkResp(200, DATAFLOW_LIST);
  return mkResp(204, null);
}

// --- Tests ----------------------------------------------------------------------

describe('ImfSdmxService.fetchDataflowStructure', () => {
  let svc: ImfSdmxService;

  beforeEach(() => {
    fetchWithTimeout.mockReset();
    fetchWithTimeout.mockImplementation((url: string) => Promise.resolve(route(url)));
    // ImfSdmxService never reads config/storage (caching goes through ctx.state).
    svc = new ImfSdmxService(
      {} as AppConfig,
      {} as StorageService,
      'https://api.imf.org/external/sdmx/3.0',
      30_000,
    );
  });

  const findDim = (s: Awaited<ReturnType<ImfSdmxService['fetchDataflowStructure']>>, id: string) =>
    s.dimensions.find((d) => d.id === id);

  // -- #10: codelist resolution ------------------------------------------------

  it('#10 resolves the suffixed _PUB codelist for ER INDICATOR (CL_ER_INDICATOR_PUB, 10 codes)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('ER', undefined, undefined, ctx);

    const indicator = findDim(s, 'INDICATOR');
    expect(indicator?.codelist).toHaveLength(10);
    expect(indicator?.codelist[0]).toEqual({ id: 'ECU_XDC', name: 'ECU per domestic currency' });
    expect(indicator?.codelistRef).toEqual({
      id: 'CL_ER_INDICATOR_PUB',
      agencyId: 'IMF.STA',
      version: '1.0.0',
    });
  });

  it('#10 resolves every ER dimension (COUNTRY via _PUB, FREQUENCY via concept id → CL_FREQ)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('ER', undefined, undefined, ctx);

    // COUNTRY → CL_ER_COUNTRY_PUB (flow-specific, _PUB suffix)
    expect(findDim(s, 'COUNTRY')?.codelist).toHaveLength(2);
    // FREQUENCY dim id ≠ concept id (FREQ) → resolves via the concept-derived CL_FREQ
    expect(findDim(s, 'FREQUENCY')?.codelist.map((c) => c.id)).toEqual(['A', 'M']);
    // No dimension is left with an empty codelist.
    expect(s.dimensions.every((d) => d.codelist.length > 0)).toBe(true);
  });

  it('#10 resolves a shared DSD via the DSD-own id, not the queried flow id (IIP → CL_BOP_INDICATOR, 979 codes)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('IIP', undefined, undefined, ctx);

    // The fixture has NO CL_IIP_INDICATOR — resolving 979 proves the flow token
    // came from DSD_BOP, not the queried "IIP".
    expect(findDim(s, 'INDICATOR')?.codelist).toHaveLength(979);
    expect(s.keyFormat).toBe('COUNTRY.INDICATOR.FREQUENCY');
  });

  it('#10 fetches the DSD named in the URN with the +stripped version, never a DSD_<flow> guess', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    await svc.fetchDataflowStructure('ER', undefined, undefined, ctx);

    const urls = fetchWithTimeout.mock.calls.map((c) => c[0] as string);
    // The datastructure fetch targets DSD_ER_PUB at the concrete version 4.0.0 ("+" stripped).
    expect(urls.some((u) => u.includes('/datastructure/IMF.STA/DSD_ER_PUB/4.0.0'))).toBe(true);
    // The buggy DSD_<flow> guess is never attempted.
    expect(urls.some((u) => u.includes('DSD_ER/'))).toBe(false);
  });

  // -- #10 root cause 1: don't retry the 204 ----------------------------------

  it('#10 treats a 204 DSD response as a definitive miss (no retry storm) and falls back', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('MISS', undefined, undefined, ctx);

    // The 204'd DSD id is fetched exactly once — retryable:false skips the retry budget.
    const missCalls = fetchWithTimeout.mock.calls.filter((c) =>
      (c[0] as string).includes('DSD_MISSING'),
    );
    expect(missCalls).toHaveLength(1);
    // The fallback still resolves the structure.
    expect(findDim(s, 'INDICATOR')?.codelist).toHaveLength(979);
    expect(s.name).toBe('Missing DSD Flow');
  });

  // -- #10 root cause 2: fallback derives the flow token from the DSD's own id --

  it('#10 fallback path (no URN) derives the codelist flow token from dataStructures[0].id', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('NOURN', undefined, undefined, ctx);

    // Fallback response carries DSD_BOP; INDICATOR must resolve via CL_BOP_INDICATOR.
    expect(findDim(s, 'INDICATOR')?.codelist).toHaveLength(979);
    expect(s.dsdId).toBe('DSD_BOP');
  });

  // -- #20: codelists the naming convention cannot name ------------------------

  it('#20 resolves a string enumeration URN on the dimension (NA_MAIN REF_AREA → IMF:CL_AREA)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('NA_MAIN', undefined, undefined, ctx);

    // No CL_NA_MAIN_REF_AREA and no CL_REF_AREA ship, so the convention cannot
    // reach this — only the enumeration URN names IMF:CL_AREA.
    expect(findDim(s, 'REF_AREA')?.codelist).toEqual([
      { id: 'USA', name: 'United States' },
      { id: 'W0', name: 'World' },
    ]);
    expect(findDim(s, 'STO')?.codelist.map((c) => c.id)).toEqual(['B1GQ']);
    expect(s.dimensions.every((d) => d.codelist.length > 0)).toBe(true);
  });

  it('#20 resolves two dimensions onto the same enumerated codelist (NA_MAIN REF_AREA / COUNTERPART_AREA)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('NA_MAIN', undefined, undefined, ctx);

    expect(findDim(s, 'COUNTERPART_AREA')?.codelist.map((c) => c.id)).toEqual(['USA', 'W0']);
  });

  it('#20 resolves via the concept core representation when the dimension has none (CTOT WGT_TYPE → CL_CTOT_WEIGHT_TYPE)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('CTOT', undefined, undefined, ctx);

    // The convention would look for CL_CTOT_WGT_TYPE, which does not exist —
    // the concept names CL_CTOT_WEIGHT_TYPE instead.
    expect(findDim(s, 'WGT_TYPE')?.codelist).toEqual([
      { id: 'FIXED', name: 'Fixed weights' },
      { id: 'ROLLING', name: 'Rolling weights' },
    ]);
    // INDICATOR reaches the same codelist by either route — asserted so the
    // concept path is shown not to cost the dimensions the convention did resolve.
    expect(findDim(s, 'INDICATOR')?.codelist.map((c) => c.id)).toEqual(['XCTOT']);
  });

  it('#20 resolves through an upstream casing typo and a trailing version (LS TYPE_OF_TRANSFORMATION → CL_LS_TYPE_OF_TRANSFORMAtION)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('LS', undefined, undefined, ctx);

    // Two misses in one dimension: CL_LS_TYPE_OF_TRANSFORMATION (the convention's
    // spelling) is not shipped, and the concept URN cites 1.0.0 while the codelist
    // ships at 1.0.1 — so the version key has to widen to the agency-qualified id.
    expect(findDim(s, 'TYPE_OF_TRANSFORMATION')?.codelist).toEqual([{ id: 'IX', name: 'Index' }]);
  });

  it('#20 resolves a counterpart dimension onto the primary codelist (DIP COUNTERPART_COUNTRY → CL_DIP_COUNTRY)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('DIP', undefined, undefined, ctx);

    // No CL_DIP_COUNTERPART_COUNTRY exists — both dimensions share CL_DIP_COUNTRY.
    expect(findDim(s, 'COUNTERPART_COUNTRY')?.codelist.map((c) => c.id)).toEqual(['USA', 'JPN']);
    expect(findDim(s, 'COUNTRY')?.codelist.map((c) => c.id)).toEqual(['USA', 'JPN']);
  });

  it('#20 prefers the cited codelist URN over a naming-convention match that also exists (GS_ED GENDER → CL_SEX, not CL_GENDER)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('GS_ED', undefined, undefined, ctx);

    // Both codelists ship and both are reachable: CL_GENDER by the CL_<DIM>
    // convention, CL_SEX by the concept URN. The URN is the structure's own
    // reference, so it wins — resolving CL_GENDER here would hand the caller
    // codes (W, NB) the dataflow never emits while omitting F and _T, which it does.
    expect(findDim(s, 'GENDER')?.codelist.map((c) => c.id)).toEqual(['F', 'M', '_T']);
  });

  it('#20 keeps the naming convention for structures that cite no codelist URN (ER, IIP)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });

    // The ER/IIP fixtures ship no concept schemes and no localRepresentation —
    // resolution here can only come from the convention.
    const er = await svc.fetchDataflowStructure('ER', undefined, undefined, ctx);
    expect(findDim(er, 'INDICATOR')?.codelist).toHaveLength(10);

    const iip = await svc.fetchDataflowStructure('IIP', undefined, undefined, ctx);
    expect(findDim(iip, 'INDICATOR')?.codelist).toHaveLength(979);
  });

  // -- #28: dimension labels from the concept schemes ---------------------------

  it('#28 labels each dimension from its concept rather than echoing the id', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('CTOT', undefined, undefined, ctx);

    const wgt = findDim(s, 'WGT_TYPE');
    expect(wgt?.name).toBe('Weight Type');
    expect(wgt?.name).not.toBe(wgt?.id);
    expect(findDim(s, 'INDICATOR')?.name).toBe('Indicator');
  });

  it('#28 labels dimensions on enumeration-style structures too (NA_MAIN STO → "Stocks, Transactions, Other Flows")', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('NA_MAIN', undefined, undefined, ctx);

    expect(findDim(s, 'STO')?.name).toBe('Stocks, Transactions, Other Flows');
    expect(findDim(s, 'COUNTERPART_AREA')?.name).toBe('Counterpart area');
  });

  it('#28 falls back to the dimension id when the payload ships no matching concept', async () => {
    const ctx = createMockContext({ tenantId: 'test' });

    // CTOT's FREQUENCY cites CS_MASTER_SYSTEM, which the fixture does not ship.
    const ctot = await svc.fetchDataflowStructure('CTOT', undefined, undefined, ctx);
    expect(findDim(ctot, 'FREQUENCY')?.name).toBe('FREQUENCY');

    // ER ships no concept schemes at all — every label falls back.
    const er = await svc.fetchDataflowStructure('ER', undefined, undefined, ctx);
    expect(er.dimensions.every((d) => d.name === d.id)).toBe(true);
  });

  // -- #12: identity merge -----------------------------------------------------

  it('#12 preserves the flow’s own name/version/agency and exposes the DSD identity additively', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('IIP', undefined, undefined, ctx);

    // Flow identity — NOT the shared DSD's ("Balance of Payments (BOP)" / 24.0.0).
    expect(s.name).toBe('International Investment Position (IIP)');
    expect(s.version).toBe('13.0.0');
    expect(s.agencyId).toBe('IMF.STA');
    expect(s.dataflowId).toBe('IIP');
    // DSD identity surfaced separately.
    expect(s.dsdVersion).toBe('24.0.0');
    expect(s.dsdId).toBe('DSD_BOP');
  });

  it('#12 pins version to the flow even when only the patch differs (ER 4.0.1 vs DSD 4.0.0)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('ER', undefined, undefined, ctx);

    expect(s.version).toBe('4.0.1'); // flow's own version
    expect(s.dsdVersion).toBe('4.0.0'); // DSD_ER_PUB's version
    expect(s.name).toBe('Exchange Rates (ER)');
  });

  // -- #30: description follows the flow, not the shared structure --------------

  it('#30 returns the queried flow’s own description when a shared DSD lists a sibling first', async () => {
    const ctx = createMockContext({ tenantId: 'test' });

    // DSD_BOP ships no description and lists IIP first, so IIP's text is what
    // leaked onto every other flow sharing the structure.
    const bop = await svc.fetchDataflowStructure('BOP', undefined, undefined, ctx);
    expect(bop.description).toBe(BOP_DESCRIPTION);
    expect(bop.description).not.toContain('International Investment Position');

    const spe = await svc.fetchDataflowStructure('SPE', undefined, undefined, ctx);
    expect(spe.description).toBe(SPE_DESCRIPTION);
    expect(spe.description).not.toContain('International Investment Position');
  });

  it('#30 leaves the first-listed flow’s own description intact (IIP → DSD_BOP)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('IIP', undefined, undefined, ctx);

    expect(s.description).toBe(IIP_DESCRIPTION);
  });

  it('#30 keeps every other identity field pinned to the flow while fixing description (#12)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('SPE', undefined, undefined, ctx);

    expect(s.name).toBe('Special Purpose Entities (SPEs)');
    expect(s.version).toBe('13.0.0');
    expect(s.agencyId).toBe('IMF.STA');
    expect(s.dsdId).toBe('DSD_BOP');
    expect(s.dsdVersion).toBe('24.0.0');
    // Dimensions still come from the shared DSD.
    expect(s.keyFormat).toBe('COUNTRY.INDICATOR.FREQUENCY');
  });

  it('#30 falls back to the structure’s description only when the flow publishes none (ER)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('ER', undefined, undefined, ctx);

    expect(s.description).toBe(ER_DSD_DESCRIPTION);
  });

  it('#30 prefers the flow’s description over its DSD’s when both publish one (CTOT)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('CTOT', undefined, undefined, ctx);

    expect(s.description).toBe(CTOT_FLOW_DESCRIPTION);
    expect(s.description).not.toBe(CTOT_DSD_DESCRIPTION);
  });

  it('#30 reports no description at all rather than a sibling’s when neither flow nor DSD has one', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const s = await svc.fetchDataflowStructure('BOPQ', undefined, undefined, ctx);

    // DSD_BOP lists IIP, BOP and SPE; every one of them would be a fabrication here.
    expect(s.description).toBeUndefined();
    expect(s.name).toBe('Balance of Payments, Quarterly (BOPQ)');
  });

  // -- #52: dataflow ids resolve trimmed and case-insensitively ------------------

  it('#52 findDataflow resolves a lowercase, padded id to the catalog entry', async () => {
    const ctx = createMockContext({ tenantId: 'test' });

    const found = await svc.findDataflow('  iip ', undefined, undefined, ctx);

    expect(found).toMatchObject({ id: 'IIP', agencyId: 'IMF.STA', version: '13.0.0' });
    // Agency and version constraints still apply to the case-insensitive match.
    expect(await svc.findDataflow('iip', 'IMF.STA', '13.0.0', ctx)).toMatchObject({ id: 'IIP' });
    expect(await svc.findDataflow('iip', 'IMF.RES', undefined, ctx)).toBeUndefined();
    expect(await svc.findDataflow('iipx', undefined, undefined, ctx)).toBeUndefined();
  });

  it('#52 findDataflow prefers the exact spelling when ids differ only by case', async () => {
    fetchWithTimeout.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('/structure/dataflow')
          ? mkResp(200, {
              data: {
                dataflows: [
                  { id: 'Ab', agencyID: 'IMF.STA', version: '1.0.0', names: { en: 'Mixed' } },
                  { id: 'AB', agencyID: 'IMF.STA', version: '1.0.0', names: { en: 'Upper' } },
                ],
              },
            })
          : route(url),
      ),
    );
    const ctx = createMockContext({ tenantId: 'test' });

    expect((await svc.findDataflow('AB', undefined, undefined, ctx))?.name).toBe('Upper');
    expect((await svc.findDataflow('Ab', undefined, undefined, ctx))?.name).toBe('Mixed');
  });

  // -- #67: agency and version resolve trimmed and case-insensitively -----------

  it('#67 findDataflow matches agency_id and version trimmed and case-insensitively', async () => {
    const ctx = createMockContext({ tenantId: 'test' });

    for (const [agencyId, version] of [
      ['imf.sta', undefined],
      [' IMF.STA ', ' 13.0.0 '],
      [undefined, '13.0.0'],
    ] as const) {
      expect(await svc.findDataflow('IIP', agencyId, version, ctx)).toMatchObject({
        id: 'IIP',
        agencyId: 'IMF.STA',
        version: '13.0.0',
      });
    }
    // A constraint that names no catalog entry still misses.
    expect(await svc.findDataflow('IIP', 'imf.res', undefined, ctx)).toBeUndefined();
    expect(await svc.findDataflow('IIP', undefined, '13.0.1', ctx)).toBeUndefined();
  });

  it('#67 describeDataflowMiss names the agency and version(s) a dataflow_id exists under', async () => {
    fetchWithTimeout.mockImplementation((url: string) =>
      Promise.resolve(
        new URL(url).pathname.endsWith('/structure/dataflow')
          ? mkResp(200, {
              data: {
                dataflows: [
                  { id: 'WEO', agencyID: 'IMF.RES', version: '9.0.0', names: { en: 'WEO' } },
                  { id: 'GPT', agencyID: 'IMF.SPR', version: '1.0.1', names: { en: 'GPT' } },
                  { id: 'GPT', agencyID: 'IMF.SPR', version: '1.0.0', names: { en: 'GPT' } },
                ],
              },
            })
          : route(url),
      ),
    );
    const ctx = createMockContext({ tenantId: 'test' });

    const elsewhere = await svc.describeDataflowMiss('WEO', undefined, ' 9.0.1 ', ctx);
    expect(elsewhere.message).toBe(
      "Dataflow 'WEO' not found under version '9.0.1'. It exists under IMF.RES 9.0.0 — omit agency_id and version to use it.",
    );
    expect((await svc.describeDataflowMiss('weo', 'IMF.STA', undefined, ctx)).message).toBe(
      "Dataflow 'weo' not found under agency_id 'IMF.STA'. It exists under IMF.RES 9.0.0 — omit agency_id and version to use it.",
    );
    const versions = await svc.describeDataflowMiss('GPT', 'IMF.SPR', '2.0.0', ctx);
    expect(versions.message).toBe(
      "Dataflow 'GPT' not found under agency_id 'IMF.SPR' and version '2.0.0'. It exists under IMF.SPR 1.0.1, IMF.SPR 1.0.0 — pass one of these, or omit agency_id and version for IMF.SPR 1.0.1.",
    );
    // An id the catalog lacks entirely keeps the plain message, and the declared recovery.
    expect(await svc.describeDataflowMiss('NOPE', undefined, '9.0.0', ctx)).toEqual({
      message: "Dataflow 'NOPE' not found",
    });
    expect(await svc.describeDataflowMiss('NOPE', undefined, undefined, ctx)).toEqual({
      message: "Dataflow 'NOPE' not found",
    });

    // A miss the message already explains carries a hint that does not repeat its fix.
    for (const miss of [elsewhere, versions]) {
      expect(miss.hint).toBe(
        'The dataflow_id itself is right, so keep it. imf_list_databases with filter set to the id lists every agency and version it is published under.',
      );
    }
  });

  it('#52 fetchDataflowStructure returns the catalog spelling, not the argument', async () => {
    const ctx = createMockContext({ tenantId: 'test' });

    const s = await svc.fetchDataflowStructure('iip', undefined, undefined, ctx);

    expect(s.dataflowId).toBe('IIP');
    expect(s.name).toBe('International Investment Position (IIP)');
    expect(findDim(s, 'INDICATOR')?.codelist).toHaveLength(979);
  });

  it('#52 the no-URN fallback requests the catalog spelling of a lowercase id', async () => {
    const ctx = createMockContext({ tenantId: 'test' });

    const s = await svc.fetchDataflowStructure('nourn', undefined, undefined, ctx);

    expect(s.dataflowId).toBe('NOURN');
    expect(s.dsdId).toBe('DSD_BOP');
    const fallbackUrls = fetchWithTimeout.mock.calls
      .map(([url]) => String(url))
      .filter((url) => /\/structure\/dataflow\/[^/]+\//.test(url));
    expect(fallbackUrls).toEqual([expect.stringContaining('/structure/dataflow/IMF.STA/NOURN/')]);
  });
});

// --- #26: availability constraint parsing ----------------------------------------

/**
 * Builds an availableconstraint response with the annotation and cube-region shapes IMF emits.
 * The time annotations default to WEO's live `[1980-01-01, 2032-01-01)`; null omits one.
 */
function availabilityXml(
  seriesCount: number,
  dimensions: Record<string, string[]>,
  time: { start: string | null; end: string | null } = { start: '1980-01-01', end: '2032-01-01' },
): string {
  const keyValues = Object.entries(dimensions)
    .map(
      ([dim, codes]) =>
        `<com:KeyValue id="${dim}">${codes.map((c) => `<com:Value>${c}</com:Value>`).join('')}</com:KeyValue>`,
    )
    .join('');
  const timeAnnotation = (id: string, title: string | null) =>
    title === null
      ? ''
      : `<com:Annotation id="${id}"><com:AnnotationTitle>${title}</com:AnnotationTitle></com:Annotation>`;
  return `<?xml version="1.0" encoding="utf-8"?>
<mes:Structure xmlns:mes="http://www.sdmx.org/resources/sdmxml/schemas/v2_1/message" xmlns:com="http://www.sdmx.org/resources/sdmxml/schemas/v2_1/common">
  <str:ContentConstraint xmlns:str="http://www.sdmx.org/resources/sdmxml/schemas/v2_1/structure">
    <com:Annotations>
      <com:Annotation id="series_count"><com:AnnotationTitle>${seriesCount}</com:AnnotationTitle></com:Annotation>
      ${timeAnnotation('time_period_start', time.start)}
      ${timeAnnotation('time_period_end', time.end)}
    </com:Annotations>
    <str:CubeRegion>${keyValues}</str:CubeRegion>
  </str:ContentConstraint>
</mes:Structure>`;
}

/** WEO's live COUNTRY coverage is 210 codes — well past the 20-code listing cap. */
const TWO_HUNDRED_TEN_COUNTRIES = Array.from(
  { length: 210 },
  (_, i) => `C${String(i).padStart(3, '0')}`,
);
/** A dimension right at the cap still lists in full. */
const TWENTY_CODES = Array.from({ length: 20 }, (_, i) => `X${String(i).padStart(2, '0')}`);

/** The catalog identity the availability methods take; these cases only vary the id. */
const flow = (id: string) => ({ agencyId: 'IMF.STA', id, version: '1.0.0' });

describe('ImfSdmxService.fetchAvailabilityConstraint (#26)', () => {
  let svc: ImfSdmxService;

  beforeEach(() => {
    fetchWithTimeout.mockReset();
    svc = new ImfSdmxService(
      {} as AppConfig,
      {} as StorageService,
      'https://api.imf.org/external/sdmx/3.0',
      30_000,
    );
  });

  const constrain = (dimensions: Record<string, string[]>, seriesCount = 8200) => {
    fetchWithTimeout.mockImplementation(() =>
      Promise.resolve({
        status: 200,
        ok: true,
        text: () => Promise.resolve(availabilityXml(seriesCount, dimensions)),
      }),
    );
  };

  it('keeps the pre-cap count for a dimension past the listing cap, and caps the codes', async () => {
    constrain({ COUNTRY: TWO_HUNDRED_TEN_COUNTRIES, FREQUENCY: ['A'] });
    const ctx = createMockContext({ tenantId: 'test' });

    const result = await svc.fetchAvailabilityConstraint(flow('WEO'), 'USA', ctx);

    // count is what the constraint reported; codes is the leading slice of it.
    expect(result?.available_codes.COUNTRY?.count).toBe(210);
    expect(result?.available_codes.COUNTRY?.codes).toHaveLength(20);
    expect(result?.available_codes.COUNTRY?.codes[0]).toBe('C000');
  });

  it('lists a dimension in full when its codes fit the cap, so a short list reads as complete', async () => {
    constrain({ FREQUENCY: ['A', 'M', 'Q'], INDICATOR: TWENTY_CODES });
    const ctx = createMockContext({ tenantId: 'test' });

    const result = await svc.fetchAvailabilityConstraint(flow('CPI'), 'USA', ctx);

    expect(result?.available_codes.FREQUENCY).toEqual({ count: 3, codes: ['A', 'M', 'Q'] });
    // Exactly at the cap — codes.length === count, so it renders unannotated.
    expect(result?.available_codes.INDICATOR?.count).toBe(20);
    expect(result?.available_codes.INDICATOR?.codes).toHaveLength(20);
  });

  it('reports a dimension one past the cap as capped, so 21 never reads as 20', async () => {
    constrain({ INDICATOR: [...TWENTY_CODES, 'X20'] });
    const ctx = createMockContext({ tenantId: 'test' });

    const result = await svc.fetchAvailabilityConstraint(flow('CPI'), 'USA', ctx);

    expect(result?.available_codes.INDICATOR?.count).toBe(21);
    expect(result?.available_codes.INDICATOR?.codes).toHaveLength(20);
  });

  it('carries the series count and time range alongside the per-dimension coverage', async () => {
    constrain({ FREQUENCY: ['A'] }, 0);
    const ctx = createMockContext({ tenantId: 'test' });

    const result = await svc.fetchAvailabilityConstraint(flow('EER'), 'TUR', ctx);

    expect(result?.series_count).toBe(0);
    expect(result?.time_period_start).toBe('1980-01-01');
    // The constraint's end is exclusive; the last day with data is the day before.
    expect(result?.time_period_end).toBe('2031-12-31');
  });

  it('#72 reports a time bound that is absent or not a calendar date as null', async () => {
    fetchWithTimeout.mockResolvedValue({
      status: 200,
      ok: true,
      text: () =>
        Promise.resolve(availabilityXml(52, { FREQUENCY: ['A'] }, { start: null, end: '2032' })),
    });
    const ctx = createMockContext({ tenantId: 'test' });

    const result = await svc.fetchAvailabilityConstraint(flow('WEO'), 'USA', ctx);

    expect(result).toMatchObject({ time_period_start: null, time_period_end: null });
  });

  it('#72 reads a bound whose annotation text is padded with whitespace as its date', async () => {
    fetchWithTimeout.mockResolvedValue({
      status: 200,
      ok: true,
      text: () =>
        Promise.resolve(
          availabilityXml(
            52,
            { FREQUENCY: ['A'] },
            { start: '\n  1980-01-01\n', end: ' 2032-01-01 ' },
          ),
        ),
    });
    const ctx = createMockContext({ tenantId: 'test' });

    const result = await svc.fetchAvailabilityConstraint(flow('WEO'), 'USA', ctx);

    // The strict calendar-day read would null a padded bound the portal's text still names.
    expect(result).toMatchObject({
      time_period_start: '1980-01-01',
      time_period_end: '2031-12-31',
    });
  });

  it('returns null rather than throwing when the availability lookup fails', async () => {
    fetchWithTimeout.mockRejectedValue(new Error('upstream down'));
    const ctx = createMockContext({ tenantId: 'test' });

    await expect(svc.fetchAvailabilityConstraint(flow('WEO'), 'USA', ctx)).resolves.toBeNull();
  });

  it('keeps the SDMX 2.1 base and the key-scoped and dataflow-wide path suffixes', async () => {
    constrain({ FREQUENCY: ['A'] });
    const ctx = createMockContext({ tenantId: 'test' });

    await svc.fetchAvailabilityConstraint(flow('WEO'), 'USA', ctx);
    await svc.fetchAvailabilityConstraint(flow('WEO'), '', ctx);

    const [keyed, dataflowWide] = fetchWithTimeout.mock.calls.map((call) => call[0] as string);
    expect(keyed).toMatch(
      /^https:\/\/api\.imf\.org\/external\/sdmx\/2\.1\/availableconstraint\/[^/]+\/USA\.\.$/,
    );
    expect(dataflowWide).toMatch(
      /^https:\/\/api\.imf\.org\/external\/sdmx\/2\.1\/availableconstraint\/[^/]+\/$/,
    );
  });
});

describe('ImfSdmxService.fetchDataflowAvailability (#47)', () => {
  let svc: ImfSdmxService;

  beforeEach(() => {
    fetchWithTimeout.mockReset();
    svc = new ImfSdmxService(
      {} as AppConfig,
      {} as StorageService,
      'https://api.imf.org/external/sdmx/3.0',
      30_000,
    );
  });

  it('preserves every code, series count, time bound, and variable dimension shape', async () => {
    const indicators = Array.from({ length: 145 }, (_, index) => `I${index}`);
    fetchWithTimeout.mockResolvedValue({
      status: 200,
      ok: true,
      text: () =>
        Promise.resolve(
          availabilityXml(8200, {
            COUNTRY: TWO_HUNDRED_TEN_COUNTRIES,
            INDICATOR: indicators,
            FREQUENCY: ['A'],
            UNIT_MEASURE: ['PT', 'USD'],
          }),
        ),
    });
    const ctx = createMockContext({ tenantId: 'test' });

    const result = await svc.fetchDataflowAvailability(flow('WEO'), ctx);

    expect(result).toEqual({
      series_count: 8200,
      available_codes: {
        COUNTRY: TWO_HUNDRED_TEN_COUNTRIES,
        INDICATOR: indicators,
        FREQUENCY: ['A'],
        UNIT_MEASURE: ['PT', 'USD'],
      },
      time_period_start: '1980-01-01',
      time_period_end: '2031-12-31',
    });
  });

  it('#72 reports a time bound that is absent or not a calendar date as null', async () => {
    fetchWithTimeout.mockResolvedValue({
      status: 200,
      ok: true,
      text: () =>
        Promise.resolve(
          availabilityXml(1, { COUNTRY: ['USA'] }, { start: '1980-13-01', end: null }),
        ),
    });
    const ctx = createMockContext({ tenantId: 'test' });

    const result = await svc.fetchDataflowAvailability(flow('WEO'), ctx);

    expect(result).toMatchObject({ time_period_start: null, time_period_end: null });
  });

  it.each([
    ['timeout', () => fetchWithTimeout.mockRejectedValue(new Error('timed out'))],
    [
      'non-success response',
      () => fetchWithTimeout.mockRejectedValue(new Error('Fetch failed. Status: 503')),
    ],
    [
      'malformed response',
      () =>
        fetchWithTimeout.mockResolvedValue({
          status: 200,
          ok: true,
          text: () => Promise.resolve('<html>not an SDMX constraint</html>'),
        }),
    ],
    [
      'response missing series metadata',
      () =>
        fetchWithTimeout.mockResolvedValue({
          status: 200,
          ok: true,
          text: () =>
            Promise.resolve(
              availabilityXml(1, { COUNTRY: ['USA'] }).replace(
                /<com:Annotation id="series_count">[\s\S]*?<\/com:Annotation>/,
                '',
              ),
            ),
        }),
    ],
    [
      'positive series count without coverage dimensions',
      () =>
        fetchWithTimeout.mockResolvedValue({
          text: () => Promise.resolve(availabilityXml(1, {})),
        }),
    ],
  ])('returns availability_unavailable for a %s', async (_name, arrange) => {
    arrange();
    const ctx = createMockContext({ tenantId: 'test' });

    await expect(svc.fetchDataflowAvailability(flow('WEO'), ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'availability_unavailable' },
    });
  });

  it('reuses the full availability cache across page-sized consumers', async () => {
    fetchWithTimeout.mockResolvedValue({
      status: 200,
      ok: true,
      text: () => Promise.resolve(availabilityXml(8200, { COUNTRY: TWO_HUNDRED_TEN_COUNTRIES })),
    });
    const ctx = createMockContext({ tenantId: 'test' });

    const firstResult = await svc.fetchDataflowAvailability(flow('WEO'), ctx);
    const firstPage = firstResult.available_codes.COUNTRY?.slice(0, 100);
    const secondResult = await svc.fetchDataflowAvailability(flow('WEO'), ctx);
    const secondPage = secondResult.available_codes.COUNTRY?.slice(100, 200);

    expect(firstPage).toHaveLength(100);
    expect(secondPage).toHaveLength(100);
    expect(secondPage?.[0]).toBe('C100');
    expect(fetchWithTimeout).toHaveBeenCalledOnce();
  });

  it('retries after a failed request rather than caching the failure', async () => {
    const failedCtx = createMockContext({ tenantId: 'retry' });
    fetchWithTimeout.mockRejectedValueOnce(new Error('temporary failure'));
    await expect(svc.fetchDataflowAvailability(flow('CPI'), failedCtx)).rejects.toMatchObject({
      data: { reason: 'availability_unavailable' },
    });
    fetchWithTimeout.mockResolvedValueOnce({
      status: 200,
      ok: true,
      text: () => Promise.resolve(availabilityXml(1, { FREQUENCY: ['M'] })),
    });

    await expect(svc.fetchDataflowAvailability(flow('CPI'), failedCtx)).resolves.toMatchObject({
      series_count: 1,
      available_codes: { FREQUENCY: ['M'] },
    });
  });
});

describe('ImfSdmxService availability requests name the dataflow by agency, id, and version (#55)', () => {
  /**
   * GPT is published by IMF.SPR. The portal resolves a bare `GPT` as
   * `all:GPT(latest)` and answers 404; only `IMF.SPR,GPT,1.0.1` names it.
   */
  const GPT = { agencyId: 'IMF.SPR', id: 'GPT', version: '1.0.1' };
  const AVAILABILITY_BASE = 'https://api.imf.org/external/sdmx/2.1/availableconstraint';
  let svc: ImfSdmxService;

  beforeEach(() => {
    fetchWithTimeout.mockReset();
    fetchWithTimeout.mockImplementation(() =>
      Promise.resolve({
        status: 200,
        ok: true,
        text: () => Promise.resolve(availabilityXml(821, { COUNTRY: ['USA'], FREQ: ['A'] })),
      }),
    );
    svc = new ImfSdmxService(
      {} as AppConfig,
      {} as StorageService,
      'https://api.imf.org/external/sdmx/3.0',
      30_000,
    );
  });

  const requestedUrls = () => fetchWithTimeout.mock.calls.map((call) => call[0] as string);

  it('qualifies the key-scoped and dataflow-wide constraint paths', async () => {
    const ctx = createMockContext({ tenantId: 'test' });

    await svc.fetchAvailabilityConstraint(GPT, 'USA', ctx);
    await svc.fetchAvailabilityConstraint(GPT, '', ctx);

    expect(requestedUrls()).toEqual([
      `${AVAILABILITY_BASE}/IMF.SPR,GPT,1.0.1/USA..`,
      `${AVAILABILITY_BASE}/IMF.SPR,GPT,1.0.1/`,
    ]);
  });

  it('#105 caches full encoded keys independently and shares all wildcards with the flow', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    for (const key of ['USA+GBR.*.A', 'USA+GBR.*.A', 'USA.*.A', '*.*.*', undefined]) {
      await svc.fetchDataflowAvailability(GPT, ctx, ctx.signal, key);
    }
    expect(requestedUrls()).toEqual(
      ['USA%2BGBR.*.A', 'USA.*.A', ''].map(
        (scope) => `${AVAILABILITY_BASE}/IMF.SPR,GPT,1.0.1/${scope}`,
      ),
    );
  });

  it('keeps coverage of a scoped key out of ctx.state and reuses it', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const set = vi.spyOn(ctx.state, 'set').mockRejectedValue(new Error('storage is full'));

    await expect(
      svc.fetchDataflowAvailability(GPT, ctx, ctx.signal, 'USA.*.A'),
    ).resolves.toMatchObject({ series_count: 821 });
    await svc.fetchDataflowAvailability(GPT, ctx, ctx.signal, 'USA.*.A');

    expect(set).not.toHaveBeenCalled();
    expect(requestedUrls()).toHaveLength(1);
  });

  it.each([
    [400, 'Bad Request - Invalid URL'],
    [414, 'private'],
    [431, 'private'],
    [400, 'other'],
  ])('#105 sanitizes scoped HTTP %i (%s)', async (status, body) => {
    const ctx = createMockContext();
    fetchWithTimeout.mockRejectedValueOnce(
      new McpError(JsonRpcErrorCode.InvalidParams, 'private URL', {
        status,
        body,
        errorSource: 'FetchHttpError',
      }),
    );
    await expect(
      svc.fetchDataflowAvailability(GPT, ctx, ctx.signal, 'USA.*.A'),
    ).rejects.toMatchObject({
      message: expect.not.stringContaining('private'),
      data: { reason: body === 'other' ? 'availability_unavailable' : 'key_too_long' },
    });
  });

  it('qualifies the uncapped dataflow availability path', async () => {
    const ctx = createMockContext({ tenantId: 'test' });

    const result = await svc.fetchDataflowAvailability(GPT, ctx);

    expect(requestedUrls()).toEqual([`${AVAILABILITY_BASE}/IMF.SPR,GPT,1.0.1/`]);
    expect(result.series_count).toBe(821);
  });

  it('caches coverage per agency, id, and version, so another version is fetched fresh', async () => {
    const ctx = createMockContext({ tenantId: 'test' });

    await svc.fetchDataflowAvailability(GPT, ctx);
    await svc.fetchDataflowAvailability(GPT, ctx);
    await svc.fetchDataflowAvailability({ ...GPT, version: '2.0.0' }, ctx);

    expect(requestedUrls()).toEqual([
      `${AVAILABILITY_BASE}/IMF.SPR,GPT,1.0.1/`,
      `${AVAILABILITY_BASE}/IMF.SPR,GPT,2.0.0/`,
    ]);
  });

  it('ignores an entry cached under the key that held the exclusive end (#72)', async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    await ctx.state.set('imf/availability/dataflow/IMF.SPR/GPT/1.0.1', {
      series_count: 999,
      available_codes: {},
      time_period_start: '1980-01-01',
      time_period_end: '2032-01-01',
    });

    const result = await svc.fetchDataflowAvailability(GPT, ctx);

    expect(requestedUrls()).toEqual([`${AVAILABILITY_BASE}/IMF.SPR,GPT,1.0.1/`]);
    expect(result.series_count).toBe(821);
  });
});

// --- #24: dataflow-list error boundary -------------------------------------------

/**
 * The configured base URL points at a private mirror here, not the public portal —
 * IMF_BASE_URL is user-configurable, so leaking it discloses deployment topology.
 */
const PRIVATE_BASE_URL = 'https://sdmx-mirror.internal.example/external/sdmx/3.0';
const UPSTREAM_BODY = '{"statusCode":404,"message":"Resource not found","trace":"mirror-node-7"}';

/**
 * The exact shape `fetchWithTimeout` throws on a non-2xx: the resolved URL in the
 * message plus the upstream body under both the canonical and legacy field names.
 */
const leakyFetchError = (url: string) =>
  new McpError(JsonRpcErrorCode.NotFound, `Fetch failed for ${url}. Status: 404`, {
    status: 404,
    statusText: 'Not Found',
    body: UPSTREAM_BODY,
    statusCode: 404,
    responseBody: UPSTREAM_BODY,
    errorSource: 'FetchHttpError',
  });

/** Everything a client can read off a thrown error, flattened for substring assertions. */
const serializeError = (err: unknown) =>
  JSON.stringify({
    message: err instanceof Error ? err.message : String(err),
    data: err instanceof McpError ? err.data : undefined,
  });

describe('ImfSdmxService.fetchDataflows error boundary (#24)', () => {
  let svc: ImfSdmxService;

  beforeEach(() => {
    fetchWithTimeout.mockReset();
    fetchWithTimeout.mockImplementation((url: string) =>
      Promise.reject(leakyFetchError(url as string)),
    );
    svc = new ImfSdmxService({} as AppConfig, {} as StorageService, PRIVATE_BASE_URL, 30_000);
  });

  it('leaks neither the configured base URL nor the upstream body into the client error', async () => {
    const ctx = createMockContext({ tenantId: 'test' });

    const err = await svc.fetchDataflows(ctx).then(
      () => {
        throw new Error('expected fetchDataflows to reject');
      },
      (e: unknown) => e,
    );

    // Assert on everything the client can see, not one field.
    const wire = serializeError(err);
    expect(wire).not.toContain('sdmx-mirror.internal.example');
    expect(wire).not.toContain('/structure/dataflow');
    expect(wire).not.toContain('Resource not found');
    expect(wire).not.toContain('mirror-node-7');
    expect(wire).not.toContain('responseBody');
    expect(wire).not.toContain('Fetch failed');
  });

  it('rethrows a ServiceUnavailable carrying dataflow_list_unavailable and a retry hint', async () => {
    const ctx = createMockContext({ tenantId: 'test' });

    await expect(svc.fetchDataflows(ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'dataflow_list_unavailable',
        recovery: { hint: expect.stringContaining('Retry') },
      },
    });
  });

  it('sanitizes the same failure when it surfaces through findDataflow', async () => {
    const ctx = createMockContext({ tenantId: 'test' });

    const err = await svc.findDataflow('WEO', undefined, undefined, ctx).then(
      () => {
        throw new Error('expected findDataflow to reject');
      },
      (e: unknown) => e,
    );

    expect(serializeError(err)).not.toContain('sdmx-mirror.internal.example');
    expect(err).toMatchObject({ data: { reason: 'dataflow_list_unavailable' } });
  });

  it('message avoids "not found" so callers branching on it do not misclassify availability', async () => {
    const ctx = createMockContext({ tenantId: 'test' });

    const err = await svc.fetchDataflows(ctx).catch((e: unknown) => e);
    expect((err as Error).message.toLowerCase()).not.toContain('not found');
  });
});

// --- #15: series attributes belong to the series that carries them ---------------

/**
 * The live `USA.NGDP_RPCH+NGDPD.A` payload, trimmed to three periods. Two series
 * share one attribute definition list and point at different entries in it:
 * NGDPD is scale `"9"`, NGDP_RPCH the `"0"` no-scale sentinel. The attribute
 * entries are INDICES into `values`, which is why DECIMALS_DISPLAYED reads as a
 * plain `0` unless it is resolved — the series displays three decimals.
 */
const WEO_TWO_SERIES = {
  data: {
    dataSets: [
      {
        series: {
          '0:0:0': {
            attributes: [0, 0, 0, '9/30/2025'],
            observations: { '0': ['21375275000000'], '1': ['23725650000000'] },
          },
          '0:1:0': {
            attributes: [1, 0, 0, '9/30/2025'],
            observations: { '0': ['-2.081277'], '1': ['6.151865'] },
          },
        },
      },
    ],
    structures: [
      {
        attributes: {
          series: [
            { id: 'SCALE', values: [{ id: '9' }, { id: '0' }] },
            { id: 'DECIMALS_DISPLAYED', values: [{ id: '3' }] },
            { id: 'OVERLAP', values: [{ id: 'OL' }] },
            { id: 'COUNTRY_UPDATE_DATE' },
          ],
          observation: [],
        },
        dimensions: {
          series: [
            { id: 'COUNTRY', values: [{ id: 'USA' }] },
            { id: 'INDICATOR', values: [{ id: 'NGDPD' }, { id: 'NGDP_RPCH' }] },
            { id: 'FREQUENCY', values: [{ id: 'A' }] },
          ],
          observation: [{ id: 'TIME_PERIOD', values: [{ value: '2020' }, { value: '2021' }] }],
        },
      },
    ],
  },
};

describe('ImfSdmxService.fetchData series attributes (#15)', () => {
  let svc: ImfSdmxService;

  beforeEach(() => {
    fetchWithTimeout.mockReset();
    fetchWithTimeout.mockImplementation(() =>
      Promise.resolve({
        status: 200,
        ok: true,
        text: () => Promise.resolve(JSON.stringify(WEO_TWO_SERIES)),
      }),
    );
    svc = new ImfSdmxService(
      {} as AppConfig,
      {} as StorageService,
      'https://api.imf.org/external/sdmx/3.0',
      30_000,
    );
  });

  const query = async () => {
    const ctx = createMockContext({ tenantId: 'test' });
    return svc.fetchData(
      'IMF.RES',
      'WEO',
      '9.0.0',
      'USA.NGDP_RPCH+NGDPD.A',
      undefined,
      undefined,
      ctx,
    );
  };

  it('keys each decoded series to its own attributes', async () => {
    const result = await query();

    expect(result.seriesAttributesByKey['USA.NGDPD.A']?.scale).toBe('9');
    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']?.scale).toBe('0');
  });

  it('covers every series present in the observations', async () => {
    const result = await query();

    const observed = new Set(result.observations.map((obs) => obs.series_key));
    expect([...observed].sort()).toEqual(['USA.NGDPD.A', 'USA.NGDP_RPCH.A']);
    for (const key of observed) {
      expect(result.seriesAttributesByKey[key]).toBeDefined();
    }
  });

  it('describes the first series in the flat field, not whichever was decoded last', async () => {
    const result = await query();

    expect(result.seriesAttributes).toEqual(result.seriesAttributesByKey['USA.NGDPD.A']);
  });

  it('resolves DECIMALS_DISPLAYED through the attribute definition, not as its index', async () => {
    const result = await query();

    // The entry is index 0 into values [{ id: "3" }] — reading it straight
    // reports a series that displays three decimals as displaying none.
    expect(result.seriesAttributes.decimals).toBe(3);
    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']?.decimals).toBe(3);
  });

  it('reports null attributes for a series the payload describes none for', async () => {
    fetchWithTimeout.mockImplementation(() =>
      Promise.resolve({
        status: 200,
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              data: {
                dataSets: [{ series: { '0:0:0': { observations: { '0': ['1.5'] } } } }],
                structures: WEO_TWO_SERIES.data.structures,
              },
            }),
          ),
      }),
    );

    const result = await query();

    expect(result.seriesAttributesByKey['USA.NGDPD.A']).toEqual({
      latest_actual_annual_data: null,
      base_year: null,
      country_update_date: null,
      unit: null,
      scale: null,
      decimals: null,
    });
  });

  it('decodes a wide result in time proportional to its series count', async () => {
    // A `*` key on a wide dataflow resolves to tens of thousands of series, so
    // any per-series step that walks the accumulated set makes the decode
    // quadratic and the query unanswerable. The bound is ~60x the linear cost,
    // wide enough that only a change in the growth curve trips it.
    const count = 20_000;
    const series: Record<string, unknown> = {};
    for (let i = 0; i < count; i++) {
      series[`${i}:0:0`] = { attributes: [i % 2, 0, 0, 'x'], observations: { '0': ['1.5'] } };
    }
    fetchWithTimeout.mockImplementation(() =>
      Promise.resolve({
        status: 200,
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              data: {
                dataSets: [{ series }],
                structures: [
                  {
                    ...WEO_TWO_SERIES.data.structures[0],
                    dimensions: {
                      ...WEO_TWO_SERIES.data.structures[0]!.dimensions,
                      series: [
                        {
                          id: 'COUNTRY',
                          values: Array.from({ length: count }, (_, i) => ({ id: `C${i}` })),
                        },
                        { id: 'INDICATOR', values: [{ id: 'NGDPD' }] },
                        { id: 'FREQUENCY', values: [{ id: 'A' }] },
                      ],
                    },
                  },
                ],
              },
            }),
          ),
      }),
    );

    const started = process.threadCpuUsage();
    const result = await query();
    const cpu = process.threadCpuUsage(started);

    expect(Object.keys(result.seriesAttributesByKey)).toHaveLength(count);
    expect((cpu.user + cpu.system) / 1000).toBeLessThan(1500);
  });

  it('reads an attribute that ships no values as the literal it carries', async () => {
    // Not every series attribute is coded. Where the definition omits `values`
    // the series entry IS the value, so a decode that only ever indexes into a
    // definition reports nothing for the attributes SDMX carries inline.
    fetchWithTimeout.mockImplementation(() =>
      Promise.resolve({
        status: 200,
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              data: {
                dataSets: [
                  { series: { '0:0:0': { attributes: ['4'], observations: { '0': ['1.5'] } } } },
                ],
                structures: [
                  {
                    ...WEO_TWO_SERIES.data.structures[0],
                    attributes: {
                      series: [{ id: 'DECIMALS_DISPLAYED' }],
                      observation: [],
                    },
                  },
                ],
              },
            }),
          ),
      }),
    );

    const result = await query();

    expect(result.seriesAttributesByKey['USA.NGDPD.A']?.decimals).toBe(4);
  });
});

// --- #32: the portal spells unit / scale / precision several ways ----------------

/**
 * A one-series payload whose series attribute definitions are supplied by the
 * caller, so a fixture differs from another only in what the attributes are
 * NAMED. Series dimensions and observations are fixed — the series always
 * decodes to `USA.NGDPD.A` — which is what makes two spellings directly
 * comparable as decoded output rather than as matched ids.
 */
const attributeFixture = (
  defs: Array<{ id: string; values?: Array<{ id: string }> }>,
  entries: Array<string | number | null>,
) => ({
  data: {
    dataSets: [{ series: { '0:0:0': { attributes: entries, observations: { '0': ['1.5'] } } } }],
    structures: [
      {
        attributes: { series: defs, observation: [] as SdmxAttributeDef[] },
        dimensions: {
          series: [
            { id: 'COUNTRY', values: [{ id: 'USA' }] },
            { id: 'INDICATOR', values: [{ id: 'NGDPD' }] },
            { id: 'FREQUENCY', values: [{ id: 'A' }] },
          ],
          observation: [{ id: 'TIME_PERIOD', values: [{ value: '2020' }] }],
        },
      },
    ],
  },
});

/**
 * The series attribute definitions `NA_MAIN` actually ships, in the order the
 * live payload lists them, with the entries a real series carries. Only three
 * positions are populated and the two that matter sit at 6 and 10 — reproducing
 * the shape is the point, since an index taken against a shorter list would
 * read the wrong slot even with the right id matched.
 */
const NA_MAIN_ATTR_DEFS = [
  { id: 'REF_PERIOD_DETAIL' },
  { id: 'REPYEARSTART' },
  { id: 'REPYEAREND' },
  { id: 'TIME_FORMAT', values: [{ id: 'P1Y' }] },
  { id: 'TIME_PER_COLLECT' },
  { id: 'REF_YEAR_PRICE' },
  { id: 'DECIMALS', values: [{ id: '2' }] },
  { id: 'TABLE_IDENTIFIER' },
  { id: 'TITLE' },
  { id: 'TITLE_COMPL' },
  { id: 'UNIT_MULT', values: [{ id: '0' }] },
  { id: 'LAST_UPDATE' },
  { id: 'COMPILING_ORG' },
  { id: 'COMMENT_TS' },
  { id: 'DATA_COMP' },
  { id: 'CURRENCY' },
  { id: 'DISS_ORG' },
];
const NA_MAIN_ATTR_ENTRIES = [
  null,
  null,
  null,
  0,
  null,
  null,
  0,
  null,
  null,
  null,
  0,
  null,
  null,
  null,
  null,
  null,
  null,
];

describe('ImfSdmxService.fetchData attribute id aliases (#32)', () => {
  let svc: ImfSdmxService;

  beforeEach(() => {
    fetchWithTimeout.mockReset();
    svc = new ImfSdmxService(
      {} as AppConfig,
      {} as StorageService,
      'https://api.imf.org/external/sdmx/3.0',
      30_000,
    );
  });

  const decode = async (payload: unknown) => {
    fetchWithTimeout.mockImplementation(() =>
      Promise.resolve({
        status: 200,
        ok: true,
        text: () => Promise.resolve(JSON.stringify(payload)),
      }),
    );
    const ctx = createMockContext({ tenantId: 'test' });
    const result = await svc.fetchData(
      'IMF.RES',
      'TEST_FLOW',
      '9.0.0',
      'USA.NGDPD.A',
      undefined,
      undefined,
      ctx,
    );
    return result.seriesAttributesByKey['USA.NGDPD.A'];
  };

  /**
   * Each pair is the same fact under two ids. Asserting the two decode to the
   * same record — rather than asserting an alias list contains a string — is
   * what fails if a spelling is matched but the value behind it is not resolved.
   */
  const equivalentSpellings: Array<{
    attribute: string;
    imf: { id: string; values?: Array<{ id: string }> };
    other: { id: string; values?: Array<{ id: string }> };
    entry: string | number | null;
  }> = [
    {
      attribute: 'unit',
      imf: { id: 'UNIT', values: [{ id: 'PER_100000_POP' }] },
      other: { id: 'UNIT_MEASURE', values: [{ id: 'PER_100000_POP' }] },
      entry: 0,
    },
    {
      attribute: 'scale',
      imf: { id: 'SCALE', values: [{ id: '9' }] },
      other: { id: 'UNIT_MULT', values: [{ id: '9' }] },
      entry: 0,
    },
    {
      attribute: 'decimals',
      imf: { id: 'DECIMALS_DISPLAYED', values: [{ id: '2' }] },
      other: { id: 'DECIMALS', values: [{ id: '2' }] },
      entry: 0,
    },
    {
      attribute: 'decimals',
      imf: { id: 'DECIMALS_DISPLAYED', values: [{ id: '2' }] },
      other: { id: 'DECIMAL_DISPLAYED', values: [{ id: '2' }] },
      entry: 0,
    },
  ];

  for (const { attribute, imf, other, entry } of equivalentSpellings) {
    it(`decodes ${attribute} the same from ${other.id} as from ${imf.id}`, async () => {
      const viaImf = await decode(attributeFixture([imf], [entry]));
      const viaOther = await decode(attributeFixture([other], [entry]));

      expect(viaOther).toEqual(viaImf);
      expect(viaOther?.[attribute as 'unit' | 'scale' | 'decimals']).not.toBeNull();
    });
  }

  it('reports NA_MAIN’s own precision and scale instead of nulls', async () => {
    // The values are unrecoverable from the response when this returns nulls, so
    // a caller cannot tell whether 1312245540100 is already in units.
    const attrs = await decode(attributeFixture(NA_MAIN_ATTR_DEFS, NA_MAIN_ATTR_ENTRIES));

    expect(attrs).toEqual({ unit: null, scale: '0', decimals: 2 });
  });

  it('reads an aliased attribute that ships no values as the literal it carries', async () => {
    // PCPS spells precision `DECIMAL_DISPLAYED` and ships no `values` for it, so
    // the alias and the literal fallback have to compose.
    const attrs = await decode(attributeFixture([{ id: 'DECIMAL_DISPLAYED' }], ['4']));

    expect(attrs?.decimals).toBe(4);
  });

  it('reports null for a dataflow declaring no spelling of an attribute', async () => {
    const attrs = await decode(
      attributeFixture([{ id: 'OVERLAP', values: [{ id: 'OL' }] }, { id: 'IFS_FLAG' }], [0, null]),
    );

    expect(attrs).toEqual({ unit: null, scale: null, decimals: null });
  });

  it('prefers the IMF spelling when a payload declares two for one attribute', async () => {
    // No dataflow declares both today; pinning the order keeps one that later
    // does from resolving differently between requests.
    const attrs = await decode(
      attributeFixture(
        [
          { id: 'UNIT_MULT', values: [{ id: '3' }] },
          { id: 'SCALE', values: [{ id: '9' }] },
          { id: 'DECIMALS', values: [{ id: '1' }] },
          { id: 'DECIMALS_DISPLAYED', values: [{ id: '2' }] },
          { id: 'UNIT_MEASURE', values: [{ id: 'PT' }] },
          { id: 'UNIT', values: [{ id: 'Percent' }] },
        ],
        [0, 0, 0, 0, 0, 0],
      ),
    );

    expect(attrs).toEqual({ unit: 'Percent', scale: '9', decimals: 2 });
  });

  it('does not read an observation-attached attribute as the series scale', async () => {
    // SDG attaches UNIT_MULT to the observation and UNIT_MEASURE to the series.
    // Only the series list indexes a series' positional attributes array, so
    // reaching into the other one would mean indexing an unrelated array.
    const payload = attributeFixture([{ id: 'UNIT_MEASURE', values: [{ id: 'PT' }] }], [0]);
    payload.data.structures[0]!.attributes.observation = [
      { id: 'UNIT_MULT', values: [{ id: '6' }] },
    ];

    const attrs = await decode(payload);

    expect(attrs).toEqual({ unit: 'PT', scale: null, decimals: null });
  });
});

// --- #33: unit attaches to a dimension group, not to the whole series key --------

/**
 * The 17 dimensionGroup attribute ids `WEO` declares, in the order the live
 * payload lists them. `UNIT` sits at position 15, so a decode that assumes the
 * concept is near the front of the list reads a neighbouring attribute instead.
 */
const WEO_GROUP_ATTR_IDS = [
  'FUNCTIONAL_CAT',
  'INT_ACC_ITEM',
  'NA_STO',
  'GFS_STO',
  'COICOP_1999',
  'TRADE_FLOW',
  'COMMODITY',
  'SOC_CONCEPTS',
  'SECTOR',
  'ACCOUNTING_ENTRY',
  'INDEX_TYPE',
  'PRICES',
  'STATISTICAL_MEASURES',
  'EXRATE',
  'TRANSFORMATION',
  'UNIT',
  'REPORTING_PERIOD_TYPE',
];
const WEO_GROUP_UNIT_POSITION = WEO_GROUP_ATTR_IDS.indexOf('UNIT');

/** A dimensionGroup attribute row: every position null except UNIT, which is coded. */
const groupRow = (unitEntry: number | null) =>
  WEO_GROUP_ATTR_IDS.map((_, index) => (index === WEO_GROUP_UNIT_POSITION ? unitEntry : null));

/**
 * The dimensionGroup definitions, with UNIT carrying the codes the groups index
 * into. Every one declares its relationship, as the live payload does — that is
 * what says which slots of a group key describe the attribute.
 */
const weoGroupDefs = (unitCodes: string[]): SdmxAttributeDef[] =>
  WEO_GROUP_ATTR_IDS.map((id) => ({
    id,
    relationship: { dimensions: ['INDICATOR'] },
    ...(id === 'UNIT' ? { values: unitCodes.map((code) => ({ id: code })) } : {}),
  }));

/** The same attribute definition with its `relationship` dropped. */
const withoutRelationship = ({ relationship: _relationship, ...rest }: SdmxAttributeDef) => rest;

/**
 * A WEO-shaped payload whose UNIT lives only in the dimensionGroup bucket, as the
 * live response has it: the series' own attribute row carries scale, precision,
 * and the update date, while UNIT is declared against INDICATOR alone and its
 * values are keyed by a partial dimension key — `":0::"` pins INDICATOR to its
 * first code and wildcards COUNTRY, FREQUENCY, and TIME_PERIOD.
 */
const weoDimensionGroupFixture = (options: {
  countries: string[];
  indicators: string[];
  /** Series key → its own positional attribute row (SCALE, DECIMALS_DISPLAYED, OVERLAP, COUNTRY_UPDATE_DATE). */
  series: Record<string, Array<string | number | null>>;
  unitCodes: string[];
  dimensionGroupAttributes: Record<string, Array<string | number | null>>;
}) => ({
  data: {
    dataSets: [
      {
        dimensionGroupAttributes: options.dimensionGroupAttributes,
        series: Object.fromEntries(
          Object.entries(options.series).map(([key, attributes]) => [
            key,
            { attributes, observations: { '0': ['1.5'] } },
          ]),
        ),
      },
    ],
    structures: [
      {
        attributes: {
          series: [
            { id: 'SCALE', values: [{ id: '9' }, { id: '0' }] },
            { id: 'DECIMALS_DISPLAYED', values: [{ id: '3' }] },
            { id: 'OVERLAP', values: [{ id: 'OL' }] },
            { id: 'COUNTRY_UPDATE_DATE' },
          ],
          dimensionGroup: weoGroupDefs(options.unitCodes),
          observation: [] as SdmxAttributeDef[],
        },
        dimensions: {
          series: [
            { id: 'COUNTRY', values: options.countries.map((id) => ({ id })) },
            { id: 'INDICATOR', values: options.indicators.map((id) => ({ id })) },
            { id: 'FREQUENCY', values: [{ id: 'A' }] },
          ],
          observation: [{ id: 'TIME_PERIOD', values: [{ value: '2023' }] }],
        },
      },
    ],
  },
});

/**
 * `FSICDM` files its dimension-group attributes under two different subsets of
 * the same five-dimension key: `FSI` and `ACCOUNTS` against INDICATOR alone,
 * `UNIT` against SECTOR + INDICATOR + TRANSFORMATION. Every series therefore
 * falls in one row of each subset, and only the relationship each attribute
 * declares says which of the two describes it.
 */
const FSICDM_TWO_SUBSETS = {
  data: {
    dataSets: [
      {
        dimensionGroupAttributes: {
          '::0:::': [0, 0, null] as Array<string | number | null>,
          ':0:0:0::': [null, null, 0] as Array<string | number | null>,
          ':0:0:1::': [null, null, 1] as Array<string | number | null>,
        },
        series: {
          '0:0:0:0:0': { observations: { '0': ['1.5'] } },
          '0:0:0:1:0': { observations: { '0': ['2.5'] } },
        },
      },
    ],
    structures: [
      {
        attributes: {
          series: [] as SdmxAttributeDef[],
          dimensionGroup: [
            { id: 'FSI', relationship: { dimensions: ['INDICATOR'] }, values: [{ id: 'FSKA' }] },
            {
              id: 'ACCOUNTS',
              relationship: { dimensions: ['INDICATOR'] },
              values: [{ id: 'A1' }],
            },
            {
              id: 'UNIT',
              relationship: { dimensions: ['SECTOR', 'INDICATOR', 'TRANSFORMATION'] },
              values: [{ id: 'USD' }, { id: 'PT' }],
            },
          ] as SdmxAttributeDef[],
          observation: [] as SdmxAttributeDef[],
        },
        dimensions: {
          series: [
            { id: 'COUNTRY', values: [{ id: 'USA' }] },
            { id: 'SECTOR', values: [{ id: 'S1' }] },
            { id: 'INDICATOR', values: [{ id: 'FSKA' }] },
            { id: 'TRANSFORMATION', values: [{ id: 'LEVEL' }, { id: 'PCH' }] },
            { id: 'FREQUENCY', values: [{ id: 'Q' }] },
          ],
          observation: [{ id: 'TIME_PERIOD', values: [{ value: '2023-Q1' }] }],
        },
      },
    ],
  },
};

describe('ImfSdmxService.fetchData dimension-group attributes (#33)', () => {
  let svc: ImfSdmxService;

  beforeEach(() => {
    fetchWithTimeout.mockReset();
    svc = new ImfSdmxService(
      {} as AppConfig,
      {} as StorageService,
      'https://api.imf.org/external/sdmx/3.0',
      30_000,
    );
  });

  const decode = async (payload: unknown, key = 'USA.NGDP_RPCH.A') => {
    fetchWithTimeout.mockImplementation(() =>
      Promise.resolve({
        status: 200,
        ok: true,
        text: () => Promise.resolve(JSON.stringify(payload)),
      }),
    );
    const ctx = createMockContext({ tenantId: 'test' });
    return svc.fetchData('IMF.RES', 'WEO', '9.0.0', key, undefined, undefined, ctx);
  };

  it('reports the unit WEO carries for a series instead of null', async () => {
    // The live `USA.NGDP_RPCH.A` response: GDP at constant prices is a percentage and
    // the payload says so, in the one bucket the decode never read.
    const result = await decode(
      weoDimensionGroupFixture({
        countries: ['USA'],
        indicators: ['NGDP_RPCH'],
        series: { '0:0:0': [1, 0, 0, '9/30/2025'] },
        unitCodes: ['PT'],
        dimensionGroupAttributes: { ':0::': groupRow(0) },
      }),
    );

    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']).toEqual({
      latest_actual_annual_data: null,
      base_year: null,
      country_update_date: '9/30/2025',
      unit: 'PT',
      scale: '0',
      decimals: 3,
    });
    expect(result.seriesAttributes.unit).toBe('PT');
  });

  it('gives each series the unit of the group it falls in, not the first group listed', async () => {
    // A key spanning indicators with genuinely different units: USD for the
    // dollar level, percent for the growth rate. One shared unit here would be
    // wrong for one of them either way round.
    const result = await decode(
      weoDimensionGroupFixture({
        countries: ['USA'],
        indicators: ['NGDPD', 'NGDP_RPCH'],
        series: {
          '0:0:0': [0, 0, 0, '9/30/2025'],
          '0:1:0': [1, 0, 0, '9/30/2025'],
        },
        unitCodes: ['USD', 'PT'],
        dimensionGroupAttributes: { ':0::': groupRow(0), ':1::': groupRow(1) },
      }),
      'USA.NGDPD+NGDP_RPCH.*',
    );

    expect(result.seriesAttributesByKey['USA.NGDPD.A']).toEqual({
      latest_actual_annual_data: null,
      base_year: null,
      country_update_date: '9/30/2025',
      unit: 'USD',
      scale: '9',
      decimals: 3,
    });
    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']).toEqual({
      latest_actual_annual_data: null,
      base_year: null,
      country_update_date: '9/30/2025',
      unit: 'PT',
      scale: '0',
      decimals: 3,
    });
  });

  it('applies one group to every series inside it', async () => {
    // `USA+GBR.NGDP_RPCH.A` resolves to two series in the same group — the group
    // wildcards COUNTRY, so both read the same unit while keeping their own scale.
    const result = await decode(
      weoDimensionGroupFixture({
        countries: ['GBR', 'USA'],
        indicators: ['NGDP_RPCH'],
        series: {
          '0:0:0': [1, 0, 0, '9/30/2025'],
          '1:0:0': [1, 0, 0, '9/30/2025'],
        },
        unitCodes: ['PT'],
        dimensionGroupAttributes: { ':0::': groupRow(0) },
      }),
      'USA+GBR.NGDP_RPCH.A',
    );

    expect(result.seriesAttributesByKey['GBR.NGDP_RPCH.A']?.unit).toBe('PT');
    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']?.unit).toBe('PT');
  });

  it('leaves a series in no listed group without a unit', async () => {
    // A wildcard WEO query returns a group per indicator, so all but one miss
    // every given series. A miss must report nothing rather than the first row.
    const result = await decode(
      weoDimensionGroupFixture({
        countries: ['USA'],
        indicators: ['NGDP_RPCH'],
        series: { '0:0:0': [1, 0, 0, '9/30/2025'] },
        unitCodes: ['USD'],
        dimensionGroupAttributes: { ':7::': groupRow(0) },
      }),
    );

    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']?.unit).toBeNull();
  });

  it('resolves a group whose attribute is declared against several dimensions', async () => {
    // FSICDM pins UNIT to SECTOR + INDICATOR + TRANSFORMATION out of five series
    // dimensions, so three slots of the group key are populated at once and two
    // series differing only in the last of them read different units.
    const result = await decode(FSICDM_TWO_SUBSETS, 'USA.S1.FSKA.*.Q');

    expect(result.seriesAttributesByKey['USA.S1.FSKA.LEVEL.Q']?.unit).toBe('USD');
    expect(result.seriesAttributesByKey['USA.S1.FSKA.PCH.Q']?.unit).toBe('PT');
  });

  it('reads a concept from the group its own relationship names, not from another subset', async () => {
    // A row filed under INDICATOR alone covers both transformations at once, so
    // a unit read out of it is a statement about the wrong set of series. The
    // relationship UNIT declares is what says its row is the SECTOR + INDICATOR
    // + TRANSFORMATION one, whatever else a matching row happens to carry.
    const payload = structuredClone(FSICDM_TWO_SUBSETS);
    payload.data.dataSets[0]!.dimensionGroupAttributes['::0:::'] = [0, 0, 1];

    const result = await decode(payload, 'USA.S1.FSKA.*.Q');

    expect(result.seriesAttributesByKey['USA.S1.FSKA.LEVEL.Q']?.unit).toBe('USD');
    expect(result.seriesAttributesByKey['USA.S1.FSKA.PCH.Q']?.unit).toBe('PT');
  });

  it('resolves a relationship whose dimensions are listed out of key order', async () => {
    // `QGDP_WCA` declares one of its group attributes against
    // ["TYPE_OF_TRANSFORMATION", "INDICATOR"] — the reverse of the key order.
    // A group key is read left to right regardless, so the relationship has to
    // be ordered against the key before it names any slots.
    const payload = structuredClone(FSICDM_TWO_SUBSETS);
    payload.data.structures[0]!.attributes.dimensionGroup[2]!.relationship = {
      dimensions: ['TRANSFORMATION', 'INDICATOR', 'SECTOR'],
    };

    const result = await decode(payload, 'USA.S1.FSKA.*.Q');

    expect(result.seriesAttributesByKey['USA.S1.FSKA.LEVEL.Q']?.unit).toBe('USD');
    expect(result.seriesAttributesByKey['USA.S1.FSKA.PCH.Q']?.unit).toBe('PT');
  });

  it('reports no unit for a group declared against the observation dimension', async () => {
    // A series key says nothing about time, so a group keyed on a period cannot
    // be shown to cover a series. Reporting nothing is the only safe answer; a
    // near-miss that resolved anyway would pin one period's unit to every one.
    const payload = weoDimensionGroupFixture({
      countries: ['USA'],
      indicators: ['NGDP_RPCH'],
      series: { '0:0:0': [1, 0, 0, '9/30/2025'] },
      unitCodes: ['PT'],
      dimensionGroupAttributes: { ':0::0': groupRow(0) },
    });
    payload.data.structures[0]!.attributes.dimensionGroup =
      payload.data.structures[0]!.attributes.dimensionGroup.map((def) =>
        def.id === 'UNIT'
          ? { ...def, relationship: { dimensions: ['INDICATOR', 'TIME_PERIOD'] } }
          : def,
      );

    const result = await decode(payload);

    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']?.unit).toBeNull();
  });

  it('reports no unit when the payload declares no relationship for it', async () => {
    // Without a relationship nothing says which slots of a group key describe
    // the attribute, so no row can be shown to be this series'.
    const payload = weoDimensionGroupFixture({
      countries: ['USA'],
      indicators: ['NGDP_RPCH'],
      series: { '0:0:0': [1, 0, 0, '9/30/2025'] },
      unitCodes: ['PT'],
      dimensionGroupAttributes: { ':0::': groupRow(0) },
    });
    payload.data.structures[0]!.attributes.dimensionGroup =
      payload.data.structures[0]!.attributes.dimensionGroup.map((def) =>
        def.id === 'UNIT' ? withoutRelationship(def) : def,
      );

    const result = await decode(payload);

    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']?.unit).toBeNull();
  });

  it('decodes UNIT_MEASURE in a dimension group the same as UNIT', async () => {
    // The alias list is a property of the concept, not of the bucket it was
    // first needed in — a group spelling the concept the SDMX-standard way has
    // to resolve identically.
    const payload = weoDimensionGroupFixture({
      countries: ['USA'],
      indicators: ['NGDP_RPCH'],
      series: { '0:0:0': [1, 0, 0, '9/30/2025'] },
      unitCodes: ['PT'],
      dimensionGroupAttributes: { ':0::': groupRow(0) },
    });
    payload.data.structures[0]!.attributes.dimensionGroup =
      payload.data.structures[0]!.attributes.dimensionGroup.map((def) =>
        def.id === 'UNIT' ? { ...def, id: 'UNIT_MEASURE' } : def,
      );

    const result = await decode(payload);

    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']?.unit).toBe('PT');
  });

  it('keeps the series attribute when both buckets describe one concept', async () => {
    // No structure declares a concept at two relationships today. Pinning the
    // narrower one keeps a structure that later does from describing a single
    // series by a statement made about a set of them.
    const payload = weoDimensionGroupFixture({
      countries: ['USA'],
      indicators: ['NGDP_RPCH'],
      series: { '0:0:0': [1, 0, 0, '9/30/2025'] },
      unitCodes: ['USD'],
      dimensionGroupAttributes: { ':0::': groupRow(0) },
    });
    payload.data.structures[0]!.attributes.series = [
      { id: 'SCALE', values: [{ id: '9' }, { id: '0' }] },
      { id: 'DECIMALS_DISPLAYED', values: [{ id: '3' }] },
      { id: 'OVERLAP', values: [{ id: 'OL' }] },
      { id: 'UNIT', values: [{ id: 'PT' }] },
    ];
    payload.data.dataSets[0]!.series['0:0:0']!.attributes = [1, 0, 0, 0];

    const result = await decode(payload);

    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']?.unit).toBe('PT');
  });

  it('reports the same attributes as before for a payload with no dimension groups', async () => {
    // The bucket is absent on the structures that attach UNIT to the whole key,
    // and on every payload predating this decode. Nothing about them may move.
    const result = await decode(WEO_TWO_SERIES, 'USA.NGDP_RPCH+NGDPD.A');

    expect(result.seriesAttributesByKey['USA.NGDPD.A']).toEqual({
      latest_actual_annual_data: null,
      base_year: null,
      country_update_date: '9/30/2025',
      unit: null,
      scale: '9',
      decimals: 3,
    });
    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']).toEqual({
      latest_actual_annual_data: null,
      base_year: null,
      country_update_date: '9/30/2025',
      unit: null,
      scale: '0',
      decimals: 3,
    });
  });

  it('decodes a wide result against many groups in time proportional to its series count', async () => {
    // A wildcard WEO query returns one group per indicator — 145 live — against
    // tens of thousands of series. Scanning the groups per series would make the
    // decode quadratic, which is the growth curve this bound exists to catch.
    const seriesCount = 20_000;
    const groupCount = 145;
    const indicators = Array.from({ length: groupCount }, (_, i) => `IND${i}`);
    const series: Record<string, Array<string | number | null>> = {};
    for (let i = 0; i < seriesCount; i++) {
      series[`${i}:${i % groupCount}:0`] = [1, 0, 0, 'x'];
    }
    const dimensionGroupAttributes: Record<string, Array<string | number | null>> = {};
    for (let i = 0; i < groupCount; i++) {
      dimensionGroupAttributes[`:${i}::`] = groupRow(i);
    }
    const payload = weoDimensionGroupFixture({
      countries: Array.from({ length: seriesCount }, (_, i) => `C${i}`),
      indicators,
      series,
      unitCodes: Array.from({ length: groupCount }, (_, i) => `U${i}`),
      dimensionGroupAttributes,
    });

    const started = process.threadCpuUsage();
    const result = await decode(payload, '*.*.A');
    const cpu = process.threadCpuUsage(started);

    expect(Object.keys(result.seriesAttributesByKey)).toHaveLength(seriesCount);
    expect(result.seriesAttributesByKey['C7.IND7.A']?.unit).toBe('U7');
    expect(result.seriesAttributesByKey['C150.IND5.A']?.unit).toBe('U5');
    expect((cpu.user + cpu.system) / 1000).toBeLessThan(1500);
  });
});

// --- #34: the portal ships the declared group empty for a + key with no * -------

/** A codelist of `size` synthetic codes, as `?references=all` ships them. */
const codelistOf = (id: string, size: number) => ({
  id,
  agencyID: 'IMF.RES',
  version: '1.0.0',
  codes: Array.from({ length: size }, (_, i) => ({
    id: `${id}_${i}`,
    names: { en: `${id} ${i}` },
  })),
});

/**
 * `WEO`'s three dimensions with their live codelist sizes: 210 countries, 145
 * indicators, and a frequency list of 2. Sizes are what the probe picks its
 * widen position by, so they are the point of the fixture — widening COUNTRY
 * costs 220 KB against FREQUENCY's 6.5 KB on the live portal.
 */
const WEO34_DSD = {
  data: {
    dataStructures: [
      {
        id: 'DSD_WEO',
        agencyID: 'IMF.RES',
        version: '9.0.0',
        names: { en: 'World Economic Outlook' },
        dataStructureComponents: {
          dimensionList: {
            dimensions: [
              {
                id: 'COUNTRY',
                position: 0,
                localRepresentation: {
                  enumeration:
                    'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=IMF.RES:CL_WEO_COUNTRY(1.0.0)',
                },
              },
              {
                id: 'INDICATOR',
                position: 1,
                localRepresentation: {
                  enumeration:
                    'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=IMF.RES:CL_WEO_INDICATOR(1.0.0)',
                },
              },
              {
                id: 'FREQUENCY',
                position: 2,
                localRepresentation: {
                  enumeration:
                    'urn:sdmx:org.sdmx.infomodel.codelist.Codelist=IMF.RES:CL_WEO_FREQUENCY(1.0.0)',
                },
              },
            ],
          },
        },
      },
    ],
    codelists: [
      codelistOf('CL_WEO_COUNTRY', 210),
      codelistOf('CL_WEO_INDICATOR', 145),
      codelistOf('CL_WEO_FREQUENCY', 2),
    ],
  },
};

const WEO34_DATAFLOW_LIST = {
  data: {
    dataflows: [
      {
        id: 'WEO',
        agencyID: 'IMF.RES',
        version: '9.0.0',
        names: { en: 'World Economic Outlook (WEO)' },
        structure:
          'urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=IMF.RES:DSD_WEO(9.0+.0)',
      },
    ],
  },
};

/**
 * The live `USA.NGDP_RPCH+NGDPD.A` response: two series with their own scale and
 * precision, `UNIT` declared against INDICATOR and shipped with no values, and
 * no `dimensionGroupAttributes` at all.
 */
const weo34Suppressed = () =>
  weoDimensionGroupFixture({
    countries: ['USA'],
    indicators: ['NGDPD', 'NGDP_RPCH'],
    series: { '0:0:0': [0, 0, 0, '9/30/2025'], '0:1:0': [1, 0, 0, '9/30/2025'] },
    unitCodes: [],
    dimensionGroupAttributes: {},
  });

/**
 * What the same series come back as under a wildcard key: the group definitions
 * carry their codes and every group has a row. `indicators` is listed in the
 * reverse order of the suppressed response on purpose — the live portal does
 * reorder a dimension's `values` between two differently-shaped requests for the
 * same series, so a recovered value carried by index rather than by code lands
 * on the wrong series.
 */
const weo34Probe = () =>
  weoDimensionGroupFixture({
    countries: ['USA'],
    indicators: ['NGDP_RPCH', 'NGDPD'],
    series: { '0:0:0': [1, 0, 0, '9/30/2025'], '0:1:0': [0, 0, 0, '9/30/2025'] },
    unitCodes: ['PT', 'USD'],
    dimensionGroupAttributes: { ':0::': groupRow(0), ':1::': groupRow(1) },
  });

describe('ImfSdmxService.fetchData suppressed dimension groups (#34)', () => {
  let svc: ImfSdmxService;
  let requested: string[];

  beforeEach(() => {
    fetchWithTimeout.mockReset();
    requested = [];
    svc = new ImfSdmxService(
      {} as AppConfig,
      {} as StorageService,
      'https://api.imf.org/external/sdmx/3.0',
      30_000,
    );
  });

  /**
   * Serves the four requests a repaired query makes: the dataflow catalog, the
   * DSD the widen position is sized against, the data response, and the probe.
   * `probe` may be a payload, or a thrower standing in for an upstream that
   * fails, times out, or answers with something unparseable.
   */
  const serve = (main: unknown, probe: unknown | (() => never), dsd: unknown = WEO34_DSD) => {
    fetchWithTimeout.mockImplementation((url: string) => {
      requested.push(url);
      if (url.includes('/structure/datastructure/')) return Promise.resolve(mkResp(200, dsd));
      if (/\/structure\/dataflow\/[^/]+\//.test(url)) return Promise.resolve(mkResp(204, null));
      if (url.includes('/structure/dataflow'))
        return Promise.resolve(mkResp(200, WEO34_DATAFLOW_LIST));
      if (url.includes('measures=none')) {
        if (typeof probe === 'function') return Promise.reject(new Error('probe unavailable'));
        return Promise.resolve(mkResp(200, probe));
      }
      return Promise.resolve(mkResp(200, main));
    });
  };

  const query = (key: string) =>
    svc.fetchData(
      'IMF.RES',
      'WEO',
      '9.0.0',
      key,
      undefined,
      undefined,
      createMockContext({ tenantId: 'test' }),
    );

  /** The data requests only — the catalog and DSD reads are cached and not the cost in question. */
  const dataRequests = () => requested.filter((url) => url.includes('/data/dataflow/'));
  const probeRequests = () => dataRequests().filter((url) => url.includes('measures=none'));

  it('reports the units of a + key with no * that the * form reports', async () => {
    serve(weo34Suppressed(), weo34Probe());

    const result = await query('USA.NGDP_RPCH+NGDPD.A');

    expect(result.seriesAttributesByKey['USA.NGDPD.A']).toEqual({
      latest_actual_annual_data: null,
      base_year: null,
      country_update_date: '9/30/2025',
      unit: 'USD',
      scale: '9',
      decimals: 3,
    });
    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']).toEqual({
      latest_actual_annual_data: null,
      base_year: null,
      country_update_date: '9/30/2025',
      unit: 'PT',
      scale: '0',
      decimals: 3,
    });
  });

  it('keeps every observation the query asked for', async () => {
    serve(weo34Suppressed(), weo34Probe());

    const result = await query('USA.NGDP_RPCH+NGDPD.A');

    // The probe answers a metadata question; it must not add, drop, or reorder
    // a single row of the result the caller asked for.
    expect(result.observations).toEqual([
      { series_key: 'USA.NGDPD.A', time_period: '2023', value: 1.5, status: null },
      { series_key: 'USA.NGDP_RPCH.A', time_period: '2023', value: 1.5, status: null },
    ]);
  });

  it('makes exactly one probe request for one query', async () => {
    serve(weo34Suppressed(), weo34Probe());

    await query('USA.NGDP_RPCH+NGDPD.A');

    expect(probeRequests()).toHaveLength(1);
    expect(dataRequests()).toHaveLength(2);
  });

  it('sends no recovery request for a read whose attributes are not used', async () => {
    serve(weo34Suppressed(), weo34Probe());
    const ctx = createMockContext({ tenantId: 'test' });

    const history = await svc.fetchData(
      'IMF.RES',
      'WEO',
      '9.0.0',
      'USA.NGDP_RPCH+NGDPD.A',
      undefined,
      undefined,
      ctx,
      ctx.signal,
      undefined,
      false,
      undefined,
      true,
    );

    expect(history.observations).toHaveLength(2);
    expect(dataRequests()).toHaveLength(1);
  });

  it('widens the smallest codelist outside the group, not the dimension carrying it', async () => {
    // Any * restores the values, so the position is a pure cost choice: FREQUENCY
    // at 2 codes over INDICATOR at 145 (and it carries the group) and COUNTRY at 210.
    serve(weo34Suppressed(), weo34Probe());

    await query('USA.NGDP_RPCH+NGDPD.A');

    expect(probeRequests()[0]).toContain(encodeURIComponent('USA.NGDP_RPCH+NGDPD.*'));
  });

  it('does not probe a key whose groups already carry their values', async () => {
    serve(
      weoDimensionGroupFixture({
        countries: ['USA'],
        indicators: ['NGDPD', 'NGDP_RPCH'],
        series: { '0:0:0': [0, 0, 0, '9/30/2025'], '0:1:0': [1, 0, 0, '9/30/2025'] },
        unitCodes: ['USD', 'PT'],
        dimensionGroupAttributes: { ':0::': groupRow(0), ':1::': groupRow(1) },
      }),
      weo34Probe(),
    );

    const result = await query('USA.NGDPD+NGDP_RPCH.A');

    expect(result.seriesAttributesByKey['USA.NGDPD.A']?.unit).toBe('USD');
    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']?.unit).toBe('PT');
    expect(probeRequests()).toHaveLength(0);
  });

  it('does not probe a key that already carries a *', async () => {
    // A * is what makes the portal emit the values, so this response is already
    // as complete as the portal will make it — a second request cannot improve it.
    serve(weo34Suppressed(), weo34Probe());

    const result = await query('USA.NGDP_RPCH+NGDPD.*');

    expect(result.seriesAttributesByKey['USA.NGDPD.A']?.unit).toBeNull();
    expect(probeRequests()).toHaveLength(0);
  });

  it('does not probe a key with no + on it, however empty the group came back', async () => {
    // Around a hundred dataflows declare a unit and publish none, and their every
    // response looks exactly like a suppressed one. Only the + shape is repairable,
    // so probing on the empty group alone spends a request per query on all of
    // them and always ends in the same null.
    const single = weoDimensionGroupFixture({
      countries: ['USA'],
      indicators: ['NGDPD'],
      series: { '0:0:0': [0, 0, 0, '9/30/2025'] },
      unitCodes: [],
      dimensionGroupAttributes: {},
    });
    serve(single, weo34Probe());

    const result = await query('USA.NGDPD.A');

    expect(result.seriesAttributesByKey['USA.NGDPD.A']?.unit).toBeNull();
    expect(result.observations).toHaveLength(1);
    expect(probeRequests()).toHaveLength(0);
    expect(dataRequests()).toHaveLength(1);
  });

  it('does not probe a + that falls outside the dimensions the group is declared against', async () => {
    // WEO declares UNIT against INDICATOR, and the portal suppresses only for a +
    // there — USA+GBR.NGDP_RPCH.A resolves normally upstream. A + elsewhere is
    // therefore never the cause of an empty group, and a probe cannot repair it.
    const plusOnCountry = weoDimensionGroupFixture({
      countries: ['GBR', 'USA'],
      indicators: ['NGDPD'],
      series: { '0:0:0': [0, 0, 0, '9/30/2025'], '1:0:0': [0, 0, 0, '9/30/2025'] },
      unitCodes: [],
      dimensionGroupAttributes: {},
    });
    serve(plusOnCountry, weo34Probe());

    const result = await query('USA+GBR.NGDPD.A');

    expect(result.seriesAttributesByKey['USA.NGDPD.A']?.unit).toBeNull();
    expect(result.seriesAttributesByKey['GBR.NGDPD.A']?.unit).toBeNull();
    expect(probeRequests()).toHaveLength(0);
  });

  it('probes a + on the group dimension even when another position also carries one', async () => {
    const bothPlus = weoDimensionGroupFixture({
      countries: ['GBR', 'USA'],
      indicators: ['NGDPD', 'NGDP_RPCH'],
      series: {
        '0:0:0': [0, 0, 0, '9/30/2025'],
        '0:1:0': [1, 0, 0, '9/30/2025'],
        '1:0:0': [0, 0, 0, '9/30/2025'],
        '1:1:0': [1, 0, 0, '9/30/2025'],
      },
      unitCodes: [],
      dimensionGroupAttributes: {},
    });
    serve(bothPlus, weo34Probe());

    const result = await query('USA+GBR.NGDP_RPCH+NGDPD.A');

    expect(result.seriesAttributesByKey['USA.NGDPD.A']?.unit).toBe('USD');
    expect(result.seriesAttributesByKey['GBR.NGDP_RPCH.A']?.unit).toBe('PT');
    expect(probeRequests()).toHaveLength(1);
    // The + list on COUNTRY is carried into the probe; only FREQUENCY widens.
    expect(probeRequests()[0]).toContain(encodeURIComponent('USA+GBR.NGDP_RPCH+NGDPD.*'));
  });

  it('widens a larger codelist rather than the group dimension when the group carries the smallest', async () => {
    // Widening the dimension the group is declared against multiplies the group
    // rows themselves, so it is excluded however cheap its codelist looks. Here
    // INDICATOR holds 2 codes against FREQUENCY's 12 — smallest of the three, and
    // still not the one to widen.
    const narrowIndicatorDsd = structuredClone(WEO34_DSD);
    narrowIndicatorDsd.data.codelists = [
      codelistOf('CL_WEO_COUNTRY', 210),
      codelistOf('CL_WEO_INDICATOR', 2),
      codelistOf('CL_WEO_FREQUENCY', 12),
    ];
    serve(weo34Suppressed(), weo34Probe(), narrowIndicatorDsd);

    await query('USA.NGDP_RPCH+NGDPD.A');

    expect(probeRequests()[0]).toContain(encodeURIComponent('USA.NGDP_RPCH+NGDPD.*'));
  });

  it('does not probe a group the payload declares without a relationship', async () => {
    // Nothing then says which slots of a group key describe the attribute, so no
    // response of any shape could be read for it — and the request would be spent
    // on a value that could not be placed.
    const noRelationship = weo34Suppressed();
    noRelationship.data.structures[0]!.attributes.dimensionGroup = [
      { id: 'UNIT', values: [] as Array<{ id: string }> },
    ];
    serve(noRelationship, weo34Probe());

    const result = await query('USA.NGDP_RPCH+NGDPD.A');

    expect(result.seriesAttributesByKey['USA.NGDPD.A']?.unit).toBeNull();
    expect(probeRequests()).toHaveLength(0);
  });

  it('does not probe a payload that declares no dimension group at all', async () => {
    serve(WEO_TWO_SERIES, weo34Probe());

    const result = await query('USA.NGDP_RPCH+NGDPD.A');

    expect(result.seriesAttributesByKey['USA.NGDPD.A']).toEqual({
      latest_actual_annual_data: null,
      base_year: null,
      country_update_date: '9/30/2025',
      unit: null,
      scale: '9',
      decimals: 3,
    });
    expect(probeRequests()).toHaveLength(0);
  });

  it('leaves the unit null when the probe carries nothing either', async () => {
    // A dataflow that declares a unit and genuinely publishes none — CPI and a
    // long tail — looks identical in one response. It costs one bounded request
    // and ends where it started: null, and a successful query.
    serve(weo34Suppressed(), weo34Suppressed());

    const result = await query('USA.NGDP_RPCH+NGDPD.A');

    expect(result.seriesAttributesByKey['USA.NGDPD.A']?.unit).toBeNull();
    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']?.unit).toBeNull();
    expect(result.observations).toHaveLength(2);
    expect(probeRequests()).toHaveLength(1);
  });

  it('answers the query when the probe fails, rather than failing with it', async () => {
    serve(weo34Suppressed(), () => {
      throw new Error('unreachable');
    });

    const result = await query('USA.NGDP_RPCH+NGDPD.A');

    expect(result.seriesAttributesByKey['USA.NGDPD.A']).toEqual({
      latest_actual_annual_data: null,
      base_year: null,
      country_update_date: '9/30/2025',
      unit: null,
      scale: '9',
      decimals: 3,
    });
    expect(result.observations).toHaveLength(2);
    // One attempt, no retry — a failing probe may not multiply into a retry budget.
    expect(probeRequests()).toHaveLength(1);
  });

  it('#69 logs a failed probe by kind and status, never by the upstream origin or page', async () => {
    serve(weo34Suppressed(), weo34Probe());
    const served = fetchWithTimeout.getMockImplementation()!;
    fetchWithTimeout.mockImplementation((url: string) =>
      url.includes('measures=none') ? Promise.reject(leakyFetchError(url)) : served(url),
    );
    const ctx = createMockContext({ tenantId: 'test' });

    const result = await svc.fetchData(
      'IMF.RES',
      'WEO',
      '9.0.0',
      'USA.NGDP_RPCH+NGDPD.A',
      undefined,
      undefined,
      ctx,
    );
    // ctx.log reaches the client as notifications/message.
    const logged = (ctx.log as unknown as { calls: Array<{ msg: string; data?: unknown }> }).calls;
    const probeLog = logged.find((call) => call.msg.startsWith('Dimension-group probe'));

    expect(result.observations).toHaveLength(2);
    expect(probeLog?.data).toMatchObject({
      errorCode: JsonRpcErrorCode.NotFound,
      errorSource: 'FetchHttpError',
      status: 404,
    });
    expect(JSON.stringify(probeLog)).not.toContain('api.imf.org');
    expect(JSON.stringify(probeLog)).not.toContain('Resource not found');
  });

  it('answers the query when the structure the widen position is sized against does not resolve', async () => {
    fetchWithTimeout.mockImplementation((url: string) => {
      requested.push(url);
      if (url.includes('/structure/dataflow') && !url.includes('/WEO/'))
        return Promise.resolve(mkResp(200, WEO34_DATAFLOW_LIST));
      // Neither the DSD nor the dataflow fallback yields a structure.
      if (url.includes('/structure/')) return Promise.resolve(mkResp(200, { data: {} }));
      return Promise.resolve(mkResp(200, weo34Suppressed()));
    });

    const result = await query('USA.NGDP_RPCH+NGDPD.A');

    expect(result.seriesAttributesByKey['USA.NGDPD.A']?.unit).toBeNull();
    expect(result.observations).toHaveLength(2);
    expect(probeRequests()).toHaveLength(0);
  });

  it('does not probe a key that matched no series', async () => {
    const empty = weo34Suppressed();
    empty.data.dataSets[0]!.series = {};
    serve(empty, weo34Probe());

    const result = await query('USA.NGDP_RPCH+NGDPD.A');

    expect(result.observations).toHaveLength(0);
    expect(probeRequests()).toHaveLength(0);
  });

  it('reads a probe row filed under a different dimension subset as another concept', async () => {
    // PPI declares UNIT against TYPE_OF_TRANSFORMATION and files other groups
    // under other subsets, so the probe response carries rows that match no
    // slot UNIT names. Reading whichever row matched would pin one unit to
    // series it says nothing about.
    const probe = weo34Probe();
    probe.data.dataSets[0]!.dimensionGroupAttributes = {
      ...probe.data.dataSets[0]!.dimensionGroupAttributes,
      '0:::': groupRow(1),
    };
    serve(weo34Suppressed(), probe);

    const result = await query('USA.NGDP_RPCH+NGDPD.A');

    expect(result.seriesAttributesByKey['USA.NGDP_RPCH.A']?.unit).toBe('PT');
    expect(result.seriesAttributesByKey['USA.NGDPD.A']?.unit).toBe('USD');
  });

  it('keeps a series attribute the payload does carry ahead of the probe', async () => {
    // The probe recovers the group statement only. A concept the series' own row
    // answers is the narrower statement and stays the one reported.
    const main = weo34Suppressed();
    main.data.structures[0]!.attributes.series = [
      { id: 'SCALE', values: [{ id: '9' }, { id: '0' }] },
      { id: 'DECIMALS_DISPLAYED', values: [{ id: '3' }] },
      { id: 'OVERLAP', values: [{ id: 'OL' }] },
      { id: 'UNIT', values: [{ id: 'XDC' }] },
    ];
    main.data.dataSets[0]!.series['0:0:0']!.attributes = [0, 0, 0, 0];
    serve(main, weo34Probe());

    const result = await query('USA.NGDP_RPCH+NGDPD.A');

    expect(result.seriesAttributesByKey['USA.NGDPD.A']?.unit).toBe('XDC');
  });
});

// --- #62: a probe that fails is disclosed; one that answered empty stays silent ---

describe('ImfSdmxService.fetchData failed group probe (#62)', () => {
  const BASE_URL = 'https://api.imf.org/external/sdmx/3.0';
  const ORIGIN = new URL(BASE_URL).origin;
  let svc: ImfSdmxService;
  let probeCalls: number;
  let dataCalls: number;

  /**
   * Runs the framework's real fetchWithTimeout — its status mapping, timeout,
   * and abort classification are what the probe's catch sees — against a
   * stubbed global fetch that serves the catalog, the DSD, the data request,
   * and the attributes-only probe, routed by origin and path.
   */
  const serve = (options: {
    main: unknown;
    probe: (init?: RequestInit) => Promise<Response>;
    dsd?: unknown;
  }) => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== ORIGIN) {
          return Promise.reject(new Error(`unexpected fetch to ${url.origin}`));
        }
        const json = (body: unknown) =>
          Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
        if (url.pathname.includes('/structure/datastructure/')) {
          return json(options.dsd ?? WEO34_DSD);
        }
        if (/\/structure\/dataflow\/[^/]+\//.test(url.pathname)) {
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        if (url.pathname.endsWith('/structure/dataflow')) return json(WEO34_DATAFLOW_LIST);
        if (url.searchParams.get('measures') === 'none') {
          probeCalls++;
          return options.probe(init);
        }
        dataCalls++;
        return json(options.main);
      }),
    );
  };

  /** A probe that never answers: it settles only when its request signal aborts. */
  const hangingProbe = (init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
      '@cyanheads/mcp-ts-core/utils',
    );
    fetchWithTimeout.mockReset();
    fetchWithTimeout.mockImplementation(actual.fetchWithTimeout);
    probeCalls = 0;
    dataCalls = 0;
    svc = new ImfSdmxService({} as AppConfig, {} as StorageService, BASE_URL, 30_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const query = (key = 'USA.NGDP_RPCH+NGDPD.A', signal?: AbortSignal) =>
    svc.fetchData(
      'IMF.RES',
      'WEO',
      '9.0.0',
      key,
      undefined,
      undefined,
      createMockContext({ tenantId: 'test', ...(signal ? { signal } : {}) }),
      signal,
    );

  const PROBE_FAILURES: Array<{ name: string; probe: (init?: RequestInit) => Promise<Response> }> =
    [
      {
        name: 'an HTTP 503',
        probe: () => Promise.resolve(new Response('Service Unavailable', { status: 503 })),
      },
      {
        name: 'an unparseable body',
        probe: () =>
          Promise.resolve(
            new Response('<html><body>maintenance</body></html>', {
              status: 200,
              headers: { 'Content-Type': 'text/html' },
            }),
          ),
      },
      {
        name: 'a network failure',
        probe: () => Promise.reject(new TypeError('fetch failed')),
      },
    ];

  it.each(PROBE_FAILURES)(
    'names the unrecovered attributes and the widened key after $name',
    async ({ probe }) => {
      serve({ main: weo34Suppressed(), probe });

      const result = await query();

      expect(result.unresolvedAttributes).toEqual({
        concepts: ['unit'],
        widenedKey: 'USA.NGDP_RPCH+NGDPD.*',
        widenedDimension: 'FREQUENCY',
      });
      // The observations and every attribute the main response did carry stand.
      expect(result.observations).toHaveLength(2);
      expect(result.seriesAttributesByKey['USA.NGDPD.A']).toEqual({
        latest_actual_annual_data: null,
        base_year: null,
        country_update_date: '9/30/2025',
        unit: null,
        scale: '9',
        decimals: 3,
      });
      // One GET, never retried.
      expect(probeCalls).toBe(1);
      expect(dataCalls).toBe(1);
    },
  );

  it('names them after a probe that times out, still one request', async () => {
    serve({ main: weo34Suppressed(), probe: hangingProbe });
    vi.useFakeTimers();

    const settled = query();
    await vi.runAllTimersAsync();
    const result = await settled;

    expect(result.unresolvedAttributes).toEqual({
      concepts: ['unit'],
      widenedKey: 'USA.NGDP_RPCH+NGDPD.*',
      widenedDimension: 'FREQUENCY',
    });
    expect(result.observations).toHaveLength(2);
    expect(probeCalls).toBe(1);
  });

  it('names no key when the structure the widen position is sized against does not resolve', async () => {
    // Neither the DSD nor the dataflow fallback yields a structure.
    serve({
      main: weo34Suppressed(),
      probe: () => Promise.reject(new Error('unused')),
      dsd: { data: {} },
    });

    const result = await query();

    expect(result.unresolvedAttributes).toEqual({ concepts: ['unit'] });
    expect(result.observations).toHaveLength(2);
    expect(probeCalls).toBe(0);
  });

  it('names no key when no position outside the group has a codelist to size', async () => {
    const indicatorOnlyDsd = structuredClone(WEO34_DSD);
    indicatorOnlyDsd.data.codelists = [codelistOf('CL_WEO_INDICATOR', 145)];
    serve({
      main: weo34Suppressed(),
      probe: () => Promise.reject(new Error('unused')),
      dsd: indicatorOnlyDsd,
    });

    const result = await query();

    expect(result.unresolvedAttributes).toEqual({ concepts: ['unit'] });
    expect(probeCalls).toBe(0);
  });

  it('stays silent when the probe answered and carried no value either', async () => {
    // CPI and a long tail declare a unit and publish none: the answer is the fact.
    serve({
      main: weo34Suppressed(),
      probe: () =>
        Promise.resolve(new Response(JSON.stringify(weo34Suppressed()), { status: 200 })),
    });

    const result = await query();

    expect(result.seriesAttributesByKey['USA.NGDPD.A']?.unit).toBeNull();
    expect(result).not.toHaveProperty('unresolvedAttributes');
    expect(probeCalls).toBe(1);
  });

  it('stays silent when the probe recovers the values', async () => {
    serve({
      main: weo34Suppressed(),
      probe: () => Promise.resolve(new Response(JSON.stringify(weo34Probe()), { status: 200 })),
    });

    const result = await query();

    expect(result.seriesAttributesByKey['USA.NGDPD.A']?.unit).toBe('USD');
    expect(result).not.toHaveProperty('unresolvedAttributes');
  });

  it.each([
    ['a key that already carries a *', 'USA.NGDP_RPCH+NGDPD.*'],
    ['a key with no + on the group dimension', 'USA.NGDPD.A'],
  ])('stays silent at one request for %s', async (_, key) => {
    serve({ main: weo34Suppressed(), probe: () => Promise.reject(new Error('unused')) });

    const result = await query(key);

    expect(result).not.toHaveProperty('unresolvedAttributes');
    expect(probeCalls).toBe(0);
    expect(dataCalls).toBe(1);
  });

  it('stays silent at one request when the groups already carry their values', async () => {
    serve({
      main: weoDimensionGroupFixture({
        countries: ['USA'],
        indicators: ['NGDPD', 'NGDP_RPCH'],
        series: { '0:0:0': [0, 0, 0, '9/30/2025'], '0:1:0': [1, 0, 0, '9/30/2025'] },
        unitCodes: ['USD', 'PT'],
        dimensionGroupAttributes: { ':0::': groupRow(0), ':1::': groupRow(1) },
      }),
      probe: () => Promise.reject(new Error('unused')),
    });

    const result = await query('USA.NGDPD+NGDP_RPCH.A');

    expect(result).not.toHaveProperty('unresolvedAttributes');
    expect(probeCalls).toBe(0);
    expect(dataCalls).toBe(1);
  });

  it('fails as cancelled, never as a disclosure, when the caller cancels during the probe', async () => {
    const caller = new AbortController();
    serve({
      main: weo34Suppressed(),
      probe: (init) => {
        const pending = hangingProbe(init);
        caller.abort();
        return pending;
      },
    });

    const outcome = await query(undefined, caller.signal).then(
      () => 'resolved',
      (err: unknown) => err,
    );

    expect(outcome).toBeInstanceOf(McpError);
    expect((outcome as McpError).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(probeCalls).toBe(1);
  });
});

// --- #57: observation STATUS, coded or carried inline ---------------------------

/**
 * An `ER`-shaped monthly payload over two series (`HTI` and `DOM`). `STATUS` is
 * the third observation attribute, so its cell is the fourth entry of each
 * observation array: `[OBS_VALUE, PRECISION, DERIVATION_TYPE, STATUS]`, with
 * `DERIVATION_TYPE` coded (a JSON number indexing its `values`). Every dataflow
 * that declares `STATUS` live ships it with no `values` and carries the flag
 * itself in the cell (`[null, null, 0, "T"]`); a coded definition carries an
 * index into `values` instead. Observation arrays are not fixed-length — one that
 * stops before the `STATUS` position carries no status.
 */
const statusFixture = (
  statusDef: SdmxAttributeDef,
  observations: Record<string, Record<string, Array<string | number | null>>>,
) => ({
  data: {
    dataSets: [
      {
        series: Object.fromEntries(
          Object.entries(observations).map(([seriesKey, obs]) => [
            seriesKey,
            { attributes: [], observations: obs },
          ]),
        ),
      },
    ],
    structures: [
      {
        attributes: {
          series: [],
          observation: [
            { id: 'PRECISION' },
            { id: 'DERIVATION_TYPE', values: [{ id: 'R' }] },
            statusDef,
          ],
        },
        dimensions: {
          series: [
            { id: 'COUNTRY', values: [{ id: 'HTI' }, { id: 'DOM' }] },
            { id: 'INDICATOR', values: [{ id: 'XDC_USD' }] },
            { id: 'TYPE_OF_TRANSFORMATION', values: [{ id: 'PA_RT' }] },
            { id: 'FREQUENCY', values: [{ id: 'M' }] },
          ],
          observation: [
            {
              id: 'TIME_PERIOD',
              values: [{ value: '1991-M08' }, { value: '1991-M09' }, { value: '1991-M10' }],
            },
          ],
        },
      },
    ],
  },
});

describe('ImfSdmxService.fetchData observation status (#57)', () => {
  let svc: ImfSdmxService;

  beforeEach(() => {
    fetchWithTimeout.mockReset();
    svc = new ImfSdmxService(
      {} as AppConfig,
      {} as StorageService,
      'https://api.imf.org/external/sdmx/3.0',
      30_000,
    );
  });

  const serveAndQuery = async (payload: unknown) => {
    fetchWithTimeout.mockImplementation(() =>
      Promise.resolve({
        status: 200,
        ok: true,
        text: () => Promise.resolve(JSON.stringify(payload)),
      }),
    );
    const result = await svc.fetchData(
      'IMF.STA',
      'ER',
      '4.0.1',
      '*.XDC_USD.PA_RT.M',
      undefined,
      undefined,
      createMockContext({ tenantId: 'test' }),
    );
    return result.observations.map(({ series_key, time_period, value, status }) => ({
      series_key,
      time_period,
      value,
      status,
    }));
  };

  it('decodes a coded STATUS through its values list, per observation and per series', async () => {
    const observations = await serveAndQuery(
      statusFixture(
        { id: 'STATUS', values: [{ id: 'E' }, { id: 'B' }] },
        {
          '0:0:0:0': {
            '0': ['7.0', null, 0, 0],
            '1': ['7.45', null, 0, 1],
            '2': ['7.5', null, 0, null],
          },
          '1:0:0:0': { '0': [null, null, 0, 1] },
        },
      ),
    );

    expect(observations).toEqual([
      { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M08', value: 7, status: 'E' },
      { series_key: 'DOM.XDC_USD.PA_RT.M', time_period: '1991-M08', value: null, status: 'B' },
      { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M09', value: 7.45, status: 'B' },
      { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M10', value: 7.5, status: null },
    ]);
  });

  it('reads an inline STATUS literal when the attribute ships no values', async () => {
    const observations = await serveAndQuery(
      statusFixture(
        { id: 'STATUS' },
        {
          '0:0:0:0': {
            '0': ['7.0'],
            '1': ['7.45', null, 0, 'T'],
            '2': ['7.5', null, 0, null],
          },
          '1:0:0:0': {
            '0': [null, null, 0, 'NA'],
            '1': [null, null, 0, 'C'],
            '2': [null, null, 0, '/temporarily removed 148118'],
          },
        },
      ),
    );

    expect(observations).toEqual([
      { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M08', value: 7, status: null },
      { series_key: 'DOM.XDC_USD.PA_RT.M', time_period: '1991-M08', value: null, status: 'NA' },
      { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M09', value: 7.45, status: 'T' },
      { series_key: 'DOM.XDC_USD.PA_RT.M', time_period: '1991-M09', value: null, status: 'C' },
      { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M10', value: 7.5, status: null },
      {
        series_key: 'DOM.XDC_USD.PA_RT.M',
        time_period: '1991-M10',
        value: null,
        status: '/temporarily removed 148118',
      },
    ]);
  });

  it('#86 resolves a coded OBS_STATUS when the dataflow declares no STATUS', async () => {
    const observations = await serveAndQuery(
      statusFixture(
        { id: 'OBS_STATUS', values: [{ id: 'A' }, { id: 'M' }] },
        {
          '0:0:0:0': {
            '0': ['7.0', null, 0, 0],
            '1': ['7.45', null, 0, null],
            '2': ['7.5'],
          },
          '1:0:0:0': { '0': [null, null, 0, 1] },
        },
      ),
    );

    expect(observations).toEqual([
      { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M08', value: 7, status: 'A' },
      { series_key: 'DOM.XDC_USD.PA_RT.M', time_period: '1991-M08', value: null, status: 'M' },
      { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M09', value: 7.45, status: null },
      { series_key: 'HTI.XDC_USD.PA_RT.M', time_period: '1991-M10', value: 7.5, status: null },
    ]);
  });

  it('#86 reads an uncoded OBS_STATUS as the literal its cell carries', async () => {
    const observations = await serveAndQuery(
      statusFixture(
        { id: 'OBS_STATUS' },
        { '0:0:0:0': { '0': ['7.0', null, 0, 'A'], '1': ['7.45', null, 0, null] } },
      ),
    );

    expect(observations.map(({ status }) => status)).toEqual(['A', null]);
  });

  it('#86 reads STATUS first when a dataflow declares both, and never a confidentiality flag', async () => {
    const withExtra = (status: SdmxAttributeDef, extra: SdmxAttributeDef) => {
      const payload = statusFixture(extra, { '0:0:0:0': { '0': ['7.0', null, 0, 'X', 'T'] } });
      payload.data.structures[0]?.attributes.observation.push(status);
      return payload;
    };

    expect(await serveAndQuery(withExtra({ id: 'STATUS' }, { id: 'OBS_STATUS' }))).toMatchObject([
      { status: 'T' },
    ]);
    for (const id of ['CONF_STATUS', 'CONFIDENTIALITY_STATUS']) {
      expect(
        await serveAndQuery(statusFixture({ id }, { '0:0:0:0': { '0': ['7.0', null, 0, 'F'] } })),
      ).toMatchObject([{ status: null }]);
    }
  });
});

// --- #74: observations in the order of the dates their periods span ------------

/** 1996 at each frequency `CPI` publishes, as the portal labels its periods. */
const CPI_1996_LABELS = {
  A: ['1996'],
  Q: ['1996-Q1', '1996-Q2', '1996-Q3', '1996-Q4'],
  M: Array.from({ length: 12 }, (_, month) => `1996-M${String(month + 1).padStart(2, '0')}`),
};

/**
 * A `CPI`-shaped response for `USA+GBR.CPI.*` over the given frequencies of
 * 1996. One TIME_PERIOD list holds every frequency's labels and each series
 * indexes its own, as a mixed-frequency key returns them; `listOrder` puts that
 * list in time order or against it, so neither sort can pass on list order.
 */
const cpi1996Payload = (
  frequencies: Array<keyof typeof CPI_1996_LABELS>,
  listOrder: 'ascending' | 'descending',
) => {
  const ascending = frequencies.flatMap((frequency) => CPI_1996_LABELS[frequency]);
  const labels = listOrder === 'ascending' ? ascending : ascending.toReversed();
  const series = Object.fromEntries(
    [0, 1].flatMap((country) =>
      frequencies.map((frequency, frequencyIndex) => [
        `${country}:0:${frequencyIndex}`,
        {
          attributes: [],
          observations: Object.fromEntries(
            CPI_1996_LABELS[frequency].map((label) => [String(labels.indexOf(label)), ['1.5']]),
          ),
        },
      ]),
    ),
  );
  return {
    data: {
      dataSets: [{ series }],
      structures: [
        {
          attributes: { series: [], observation: [] },
          dimensions: {
            series: [
              { id: 'COUNTRY', values: [{ id: 'USA' }, { id: 'GBR' }] },
              { id: 'INDEX_TYPE', values: [{ id: 'CPI' }] },
              { id: 'FREQUENCY', values: frequencies.map((id) => ({ id })) },
            ],
            observation: [{ id: 'TIME_PERIOD', values: labels.map((value) => ({ value })) }],
          },
        },
      ],
    },
  };
};

describe('ImfSdmxService.fetchData observation order (#74)', () => {
  let svc: ImfSdmxService;

  beforeEach(() => {
    fetchWithTimeout.mockReset();
    svc = new ImfSdmxService(
      {} as AppConfig,
      {} as StorageService,
      'https://api.imf.org/external/sdmx/3.0',
      30_000,
    );
  });

  /** Each returned row as `<country> <time_period>`, in result order. */
  const decodedOrder = async (payload: unknown) => {
    fetchWithTimeout.mockResolvedValue({
      status: 200,
      ok: true,
      text: () => Promise.resolve(JSON.stringify(payload)),
    });
    const result = await svc.fetchData(
      'IMF.STA',
      'CPI',
      '5.0.0',
      'USA+GBR.CPI.*',
      undefined,
      undefined,
      createMockContext({ tenantId: 'test' }),
    );
    return result.observations.map((obs) => `${obs.series_key.slice(0, 3)} ${obs.time_period}`);
  };

  it.each(['ascending', 'descending'] as const)(
    'orders a mixed A/Q/M result by the dates each period spans (labels %s)',
    async (listOrder) => {
      const order = await decodedOrder(cpi1996Payload(['A', 'Q', 'M'], listOrder));

      // A month, then the quarter it opens, then the year: shorter first on a shared first day.
      const periods = [
        '1996-M01',
        '1996-Q1',
        '1996',
        '1996-M02',
        '1996-M03',
        '1996-M04',
        '1996-Q2',
        '1996-M05',
        '1996-M06',
        '1996-M07',
        '1996-Q3',
        '1996-M08',
        '1996-M09',
        '1996-M10',
        '1996-Q4',
        '1996-M11',
        '1996-M12',
      ];
      expect(order).toEqual(periods.flatMap((period) => [`USA ${period}`, `GBR ${period}`]));
    },
  );

  it.each(['ascending', 'descending'] as const)(
    'keeps a single-frequency result in label order (labels %s)',
    async (listOrder) => {
      const order = await decodedOrder(cpi1996Payload(['M'], listOrder));

      expect(order).toEqual(
        CPI_1996_LABELS.M.flatMap((period) => [`USA ${period}`, `GBR ${period}`]),
      );
    },
  );
});

// --- #64: reference periods on the series row and on each observation -----------

type AttrCell = string | number | null;

/**
 * A `CPI`-shaped monthly payload over `USA` and `KNA`. The live structure lists
 * `COMMON_REFERENCE_PERIOD` fourth among the series attributes and
 * `REFERENCE_PERIOD` third among the observation attributes, both uncoded, so a
 * series row reads `[0, null, 0, "2010A", "true"]` and an observation
 * `["154.52", null, 0, "2010A", null]`. Each test supplies its own attribute
 * definitions, so the alias and the coded/uncoded form are the variables.
 */
const referencePeriodFixture = (options: {
  seriesDefs: SdmxAttributeDef[];
  observationDefs: SdmxAttributeDef[];
  groupDefs?: SdmxAttributeDef[];
  dimensionGroupAttributes?: Record<string, AttrCell[]>;
  indicators?: string[];
  series: Record<string, { attributes?: AttrCell[]; observations: Record<string, AttrCell[]> }>;
}) => ({
  data: {
    dataSets: [
      {
        ...(options.dimensionGroupAttributes
          ? { dimensionGroupAttributes: options.dimensionGroupAttributes }
          : {}),
        series: options.series,
      },
    ],
    structures: [
      {
        attributes: {
          series: options.seriesDefs,
          ...(options.groupDefs ? { dimensionGroup: options.groupDefs } : {}),
          observation: options.observationDefs,
        },
        dimensions: {
          series: [
            { id: 'COUNTRY', values: [{ id: 'USA' }, { id: 'KNA' }] },
            { id: 'INDEX_TYPE', values: [{ id: 'CPI' }] },
            {
              id: 'COICOP_1999',
              values: (options.indicators ?? ['_T']).map((id) => ({ id })),
            },
            { id: 'TYPE_OF_TRANSFORMATION', values: [{ id: 'IX' }] },
            { id: 'FREQUENCY', values: [{ id: 'M' }] },
          ],
          observation: [
            { id: 'TIME_PERIOD', values: [{ value: '2024-M09' }, { value: '2024-M10' }] },
          ],
        },
      },
    ],
  },
});

/** The live CPI series attribute list, `COMMON_REFERENCE_PERIOD` fourth and uncoded. */
const CPI_SERIES_DEFS: SdmxAttributeDef[] = [
  { id: 'SCALE', values: [{ id: '0' }] },
  { id: 'DECIMALS_DISPLAYED' },
  { id: 'OVERLAP', values: [{ id: 'OL' }] },
  { id: 'COMMON_REFERENCE_PERIOD' },
  { id: 'IFS_FLAG' },
];

/** The live CPI observation attribute list, `REFERENCE_PERIOD` third and uncoded. */
const CPI_OBSERVATION_DEFS: SdmxAttributeDef[] = [
  { id: 'PRECISION' },
  { id: 'DERIVATION_TYPE', values: [{ id: 'O' }] },
  { id: 'REFERENCE_PERIOD' },
  { id: 'STATUS' },
];

describe('ImfSdmxService.fetchData reference periods (#64)', () => {
  let svc: ImfSdmxService;
  let requested: URL[];

  beforeEach(() => {
    fetchWithTimeout.mockReset();
    requested = [];
    svc = new ImfSdmxService(
      {} as AppConfig,
      {} as StorageService,
      'https://api.imf.org/external/sdmx/3.0',
      30_000,
    );
  });

  /** Answers the data request with `payload`; any other request is unexpected and rejects. */
  const serveAndQuery = async (payload: unknown, key = 'USA+KNA.CPI._T.IX.M') => {
    fetchWithTimeout.mockImplementation((url: string) => {
      const parsed = new URL(url);
      requested.push(parsed);
      if (parsed.origin === 'https://api.imf.org' && parsed.pathname.includes('/data/dataflow/')) {
        return Promise.resolve(mkResp(200, payload));
      }
      return Promise.reject(new Error(`unexpected request ${url}`));
    });
    return svc.fetchData(
      'IMF.STA',
      'CPI',
      '5.0.0',
      key,
      undefined,
      undefined,
      createMockContext({ tenantId: 'test' }),
    );
  };

  it('reads an uncoded literal on the series row and on each observation', async () => {
    const result = await serveAndQuery(
      referencePeriodFixture({
        seriesDefs: CPI_SERIES_DEFS,
        observationDefs: CPI_OBSERVATION_DEFS,
        series: {
          '0:0:0:0:0': {
            attributes: [0, null, 0, '2010A', 'true'],
            observations: { '1': ['154.5202941452979', null, 0, '2010A', null] },
          },
          '1:0:0:0:0': {
            attributes: [0, null, 0, 'Multiple', 'true'],
            observations: {
              '0': ['112.3', null, 0, '2010M1', null],
              '1': ['112.9', null, 0, '2010A', null],
            },
          },
        },
      }),
    );

    expect(result.seriesAttributesByKey['USA.CPI._T.IX.M']?.reference_period).toBe('2010A');
    expect(result.seriesAttributesByKey['KNA.CPI._T.IX.M']?.reference_period).toBe('Multiple');
    expect(result.seriesAttributes.reference_period).toBe('2010A');
    expect(
      result.observations.map(({ series_key, time_period, reference_period }) => [
        series_key,
        time_period,
        reference_period,
      ]),
    ).toEqual([
      ['KNA.CPI._T.IX.M', '2024-M09', '2010M1'],
      ['USA.CPI._T.IX.M', '2024-M10', '2010A'],
      ['KNA.CPI._T.IX.M', '2024-M10', '2010A'],
    ]);
  });

  it('resolves a coded index through the definition at both scopes', async () => {
    const result = await serveAndQuery(
      referencePeriodFixture({
        seriesDefs: [
          { id: 'SCALE', values: [{ id: '0' }] },
          { id: 'REFERENCE_PERIOD', values: [{ id: '2005=100' }, { id: '2010=100' }] },
        ],
        observationDefs: [{ id: 'REFERENCE_PERIOD', values: [{ id: '2016M12' }] }],
        series: {
          '0:0:0:0:0': { attributes: [0, 1], observations: { '0': ['101.2', 0] } },
        },
      }),
      'USA.CPI._T.IX.M',
    );

    // Index 1, not the literal "1" and not the first code.
    expect(result.seriesAttributesByKey['USA.CPI._T.IX.M']?.reference_period).toBe('2010=100');
    expect(result.observations[0]?.reference_period).toBe('2016M12');
  });

  it.each([
    [
      'COMMON_REFERENCE_PERIOD over REFERENCE_PERIOD',
      ['REFERENCE_PERIOD', 'COMMON_REFERENCE_PERIOD'],
      'common',
    ],
    [
      'REFERENCE_PERIOD over REFERENCE_PERIOD_REPORTED',
      ['REFERENCE_PERIOD_REPORTED', 'REFERENCE_PERIOD'],
      'reference',
    ],
    ['REFERENCE_PERIOD_REPORTED alone', ['REFERENCE_PERIOD_REPORTED'], 'reported'],
  ])('takes %s, whichever the payload lists first', async (_label, ids, expected) => {
    const values: Record<string, string> = {
      COMMON_REFERENCE_PERIOD: 'common',
      REFERENCE_PERIOD: 'reference',
      REFERENCE_PERIOD_REPORTED: 'reported',
    };
    const result = await serveAndQuery(
      referencePeriodFixture({
        seriesDefs: ids.map((id) => ({ id })),
        observationDefs: [],
        series: {
          '0:0:0:0:0': {
            attributes: ids.map((id) => values[id] ?? null),
            observations: { '0': ['1'] },
          },
        },
      }),
      'USA.CPI._T.IX.M',
    );

    expect(result.seriesAttributesByKey['USA.CPI._T.IX.M']?.reference_period).toBe(expected);
  });

  it('leaves the key off a series row and an observation that carry none', async () => {
    const result = await serveAndQuery(
      referencePeriodFixture({
        seriesDefs: CPI_SERIES_DEFS,
        observationDefs: CPI_OBSERVATION_DEFS,
        series: {
          // A null cell, and a row too short to reach the attribute.
          '0:0:0:0:0': {
            attributes: [0, null, 0, null, 'true'],
            observations: { '0': ['1.5', null, 0, null, null] },
          },
          '1:0:0:0:0': { attributes: [0], observations: { '0': ['2.5'] } },
        },
      }),
    );

    // Both series and both observations decode; only the key is absent.
    expect(Object.keys(result.seriesAttributesByKey)).toEqual([
      'USA.CPI._T.IX.M',
      'KNA.CPI._T.IX.M',
    ]);
    expect(result.observations.map(({ series_key, value }) => [series_key, value])).toEqual([
      ['USA.CPI._T.IX.M', 1.5],
      ['KNA.CPI._T.IX.M', 2.5],
    ]);
    for (const attrs of Object.values(result.seriesAttributesByKey)) {
      expect(attrs).not.toHaveProperty('reference_period');
    }
    for (const observation of result.observations) {
      expect(observation).not.toHaveProperty('reference_period');
    }
  });

  it('never fills one scope in from the other', async () => {
    const result = await serveAndQuery(
      referencePeriodFixture({
        seriesDefs: CPI_SERIES_DEFS,
        observationDefs: CPI_OBSERVATION_DEFS,
        series: {
          // Series-level only.
          '0:0:0:0:0': {
            attributes: [0, null, 0, '2010A', 'true'],
            observations: { '0': ['1.5', null, 0, null, null] },
          },
          // Observation-level only.
          '1:0:0:0:0': {
            attributes: [0, null, 0, null, 'true'],
            observations: { '0': ['2.5', null, 0, '2010M1', null] },
          },
        },
      }),
    );

    expect(result.seriesAttributesByKey['USA.CPI._T.IX.M']?.reference_period).toBe('2010A');
    expect(result.seriesAttributesByKey['KNA.CPI._T.IX.M']).not.toHaveProperty('reference_period');
    const byKey = Object.fromEntries(result.observations.map((obs) => [obs.series_key, obs]));
    expect(byKey['USA.CPI._T.IX.M']).not.toHaveProperty('reference_period');
    expect(byKey['KNA.CPI._T.IX.M']?.reference_period).toBe('2010M1');
  });

  it('does not read a group-level REFERENCE_PERIOD, and a + key on its dimension fires no probe', async () => {
    // CTOT declares REFERENCE_PERIOD against a dimension subset and publishes no
    // value for it. Shipped empty under a + on that dimension, it looks exactly
    // like a suppressed unit — but the concept is series-row only, so nothing
    // is recovered and no second request is spent on it. A populated group row
    // is not read either.
    const groupDefs: SdmxAttributeDef[] = [
      {
        id: 'REFERENCE_PERIOD',
        relationship: { dimensions: ['COICOP_1999'] },
        values: [{ id: '2010A' }],
      },
    ];
    const emptied = await serveAndQuery(
      referencePeriodFixture({
        seriesDefs: [{ id: 'SCALE', values: [{ id: '0' }] }],
        observationDefs: [],
        groupDefs: [{ id: 'REFERENCE_PERIOD', relationship: { dimensions: ['COICOP_1999'] } }],
        indicators: ['_T', 'CP01'],
        series: {
          '0:0:0:0:0': { attributes: [0], observations: { '0': ['1'] } },
          '0:0:1:0:0': { attributes: [0], observations: { '0': ['2'] } },
        },
      }),
      'USA.CPI._T+CP01.IX.M',
    );
    expect(requested).toHaveLength(1);
    expect(Object.keys(emptied.seriesAttributesByKey)).toEqual([
      'USA.CPI._T.IX.M',
      'USA.CPI.CP01.IX.M',
    ]);
    for (const attrs of Object.values(emptied.seriesAttributesByKey)) {
      expect(attrs).not.toHaveProperty('reference_period');
    }

    requested = [];
    const populated = await serveAndQuery(
      referencePeriodFixture({
        seriesDefs: [{ id: 'SCALE', values: [{ id: '0' }] }],
        observationDefs: [],
        groupDefs,
        dimensionGroupAttributes: { '::0:::': [0] },
        series: { '0:0:0:0:0': { attributes: [0], observations: { '0': ['1'] } } },
      }),
      'USA.CPI.*.IX.M',
    );
    expect(requested).toHaveLength(1);
    expect(populated.seriesAttributesByKey['USA.CPI._T.IX.M']).not.toHaveProperty(
      'reference_period',
    );
    expect(populated.unresolvedAttributes).toBeUndefined();
  });
});

describe('ImfSdmxService.fetchData request parameters (#53)', () => {
  let svc: ImfSdmxService;
  let requested: string[];

  beforeEach(() => {
    fetchWithTimeout.mockReset();
    requested = [];
    svc = new ImfSdmxService(
      {} as AppConfig,
      {} as StorageService,
      'https://api.imf.org/external/sdmx/3.0',
      30_000,
    );
    fetchWithTimeout.mockImplementation((url: string) => {
      requested.push(url);
      if (url.includes('/structure/datastructure/')) return Promise.resolve(mkResp(200, WEO34_DSD));
      if (/\/structure\/dataflow\/[^/]+\//.test(url)) return Promise.resolve(mkResp(204, null));
      if (url.includes('/structure/dataflow'))
        return Promise.resolve(mkResp(200, WEO34_DATAFLOW_LIST));
      if (url.includes('measures=none')) return Promise.resolve(mkResp(200, weo34Probe()));
      return Promise.resolve(mkResp(200, weo34Suppressed()));
    });
  });

  const dataRequests = () => requested.filter((url) => url.includes('/data/dataflow/'));
  const DATA_URL =
    'https://api.imf.org/external/sdmx/3.0/data/dataflow/IMF.RES/WEO/9.0.0/USA.NGDP_RPCH.A';

  it('requests WEO attributes without adding period bounds', async () => {
    await svc.fetchData(
      'IMF.RES',
      'WEO',
      '9.0.0',
      'USA.NGDP_RPCH.A',
      undefined,
      undefined,
      createMockContext({ tenantId: 'test' }),
    );

    expect(dataRequests()).toEqual([`${DATA_URL}?attributes=all`]);
  });

  it('sends an encoded containment filter with room for periods crossing either year boundary', async () => {
    await svc.fetchData(
      'IMF.RES',
      'WEO',
      '9.0.0',
      'USA.NGDP_RPCH.A',
      '2018',
      '2026',
      createMockContext({ tenantId: 'test' }),
    );

    expect(dataRequests()).toEqual([
      `${DATA_URL}?attributes=all&c%5BTIME_PERIOD%5D=ge%3A2017-12-26%2Ble%3A2027-01-06`,
    ]);
  });

  it('adds lastNObservations to the data request when passed', async () => {
    await svc.fetchData(
      'IMF.RES',
      'WEO',
      '9.0.0',
      'USA.NGDP_RPCH.A',
      undefined,
      undefined,
      createMockContext({ tenantId: 'test' }),
      undefined,
      1,
    );

    expect(dataRequests()).toEqual([`${DATA_URL}?attributes=all&lastNObservations=1`]);
  });

  // The portal answers N up to 2^31 - 2, HTTP 403 from there and HTTP 400 past 2^32 (2026-12-15).
  it.each([
    [1_000_000, '&lastNObservations=1000000'],
    [1_000_001, '&lastNObservations=1000001'],
    [2_147_483_646, '&lastNObservations=2147483646'],
    [2_147_483_647, ''],
    [4_294_967_297, ''],
    [Number.MAX_SAFE_INTEGER, ''],
    [1e21, ''],
  ])('#92 sends N=%s as "%s", and the whole series comes back either way', async (n, sent) => {
    const result = await svc.fetchData(
      'IMF.RES',
      'WEO',
      '9.0.0',
      'USA.NGDP_RPCH.A',
      undefined,
      undefined,
      createMockContext({ tenantId: 'test' }),
      undefined,
      n,
    );

    expect(dataRequests()).toEqual([`${DATA_URL}?attributes=all${sent}`]);
    expect(result.observations.length).toBeGreaterThan(0);
  });

  it('keeps lastNObservations off the attributes-only group probe', async () => {
    // A + key on the dimension UNIT is grouped by fires the #34 probe.
    await svc.fetchData(
      'IMF.RES',
      'WEO',
      '9.0.0',
      'USA.NGDP_RPCH+NGDPD.A',
      undefined,
      undefined,
      createMockContext({ tenantId: 'test' }),
      undefined,
      3,
    );

    const [data, probe, ...rest] = dataRequests();
    expect(rest).toEqual([]);
    expect(data).toBe(
      `https://api.imf.org/external/sdmx/3.0/data/dataflow/IMF.RES/WEO/9.0.0/${encodeURIComponent('USA.NGDP_RPCH+NGDPD.A')}?attributes=all&lastNObservations=3`,
    );
    expect(probe).toContain('attributes=series&measures=none');
    expect(probe).not.toContain('lastNObservations');
  });
});

// --- #69: a data-request failure carries no upstream body, URL, or host ------------

/**
 * The page api.imf.org returned, byte for byte, for a WEO data request whose
 * encoded key ran to 1,531 characters (2026-10-16); 1,524 was accepted. It comes
 * from the IIS front end, not the SDMX service, so it is HTML whatever Accept says.
 */
const IIS_INVALID_URL_PAGE =
  '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN""http://www.w3.org/TR/html4/strict.dtd">\r\n<HTML><HEAD><TITLE>Bad Request</TITLE>\r\n<META HTTP-EQUIV="Content-Type" Content="text/html; charset=us-ascii"></HEAD>\r\n<BODY><h2>Bad Request - Invalid URL</h2>\r\n<hr><p>HTTP Error 400. The request URL is invalid.</p>\r\n</BODY></HTML>\r\n';

describe('ImfSdmxService.fetchData error boundary (#69)', () => {
  const MIRROR_HOST = new URL(PRIVATE_BASE_URL).hostname;
  let svc: ImfSdmxService;
  let fetchStub: ReturnType<typeof vi.fn>;

  /**
   * Runs the framework's real fetchWithTimeout — its status mapping and body
   * capture are what put the leak into the error — against a stubbed global
   * fetch that answers the mirror host only.
   */
  const answer = (respond: (init?: RequestInit) => Promise<Response>) => {
    fetchStub = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== MIRROR_HOST) {
        return Promise.reject(new Error(`unexpected fetch to ${url.hostname}`));
      }
      return respond(init);
    });
    vi.stubGlobal('fetch', fetchStub);
  };

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
      '@cyanheads/mcp-ts-core/utils',
    );
    fetchWithTimeout.mockReset();
    fetchWithTimeout.mockImplementation(actual.fetchWithTimeout);
    svc = new ImfSdmxService({} as AppConfig, {} as StorageService, PRIVATE_BASE_URL, 30_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** The settled rejection of one data request, with retry backoff run out on fake timers. */
  const failedRequest = async (signal?: AbortSignal) => {
    vi.useFakeTimers();
    const settled = svc
      .fetchData(
        'IMF.RES',
        'WEO',
        '9.0.0',
        'USA+GBR.NGDP_RPCH.A',
        undefined,
        undefined,
        createMockContext({ tenantId: 'test', ...(signal ? { signal } : {}) }),
        signal,
      )
      .then(
        () => {
          throw new Error('expected fetchData to reject');
        },
        (err: unknown) => err,
      );
    await vi.runAllTimersAsync();
    return settled;
  };

  /** Nothing a client can read names the upstream, its path, or its page. */
  const expectNoLeak = (err: unknown) => {
    const wire = serializeError(err);
    expect(wire).not.toContain(MIRROR_HOST);
    expect(wire).not.toContain('/data/dataflow');
    expect(wire).not.toContain('Fetch failed');
    expect(wire).not.toContain('responseBody');
    expect(wire).not.toContain('"body"');
    expect(wire).not.toContain('<HTML>');
    expect(wire).not.toContain('upstream detail');
  };

  it('classifies the portal’s URL-length refusal page as key_too_long, sent once', async () => {
    answer(() =>
      Promise.resolve(
        new Response(IIS_INVALID_URL_PAGE, {
          status: 400,
          statusText: 'Bad Request',
          headers: { 'Content-Type': 'text/html; charset=us-ascii' },
        }),
      ),
    );

    const err = await failedRequest();

    expect(err).toBeInstanceOf(McpError);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'key_too_long', status: 400 },
    });
    expect((err as McpError).data?.retryable).toBe(false);
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expectNoLeak(err);
  });

  it.each([
    [414, 'URI Too Long'],
    [431, 'Request Header Fields Too Large'],
  ])('classifies an empty-bodied HTTP %i as key_too_long', async (status, statusText) => {
    answer(() => Promise.resolve(new Response(null, { status, statusText })));

    const err = await failedRequest();

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'key_too_long', status },
    });
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expectNoLeak(err);
  });

  it.each([
    [400, JsonRpcErrorCode.InvalidParams, 1],
    [401, JsonRpcErrorCode.Unauthorized, 1],
    [403, JsonRpcErrorCode.Forbidden, 1],
    [404, JsonRpcErrorCode.NotFound, 1],
    // Not Implemented is no transient failure: fetchWithTimeout marks it retryable: false.
    [501, JsonRpcErrorCode.ServiceUnavailable, 1],
  ])(
    'keeps HTTP %i as code %i without the upstream page or host, after %i attempt(s)',
    async (status, code, attempts) => {
      answer(() =>
        Promise.resolve(
          new Response(
            `<html><body>upstream detail from ${MIRROR_HOST} for /data/dataflow</body></html>`,
            { status },
          ),
        ),
      );

      const err = await failedRequest();

      expect(err).toBeInstanceOf(McpError);
      expect((err as McpError).code).toBe(code);
      expect((err as McpError).data?.reason).toBeUndefined();
      expect((err as McpError).data?.status).toBe(status);
      expect((err as McpError).message).toContain(`HTTP ${status}`);
      // Retried exactly as before the boundary: only transient statuses repeat.
      expect(fetchStub).toHaveBeenCalledTimes(attempts);
      expectNoLeak(err);
    },
  );

  /** The transient failure every retried data-path class settles to (#70). */
  const expectDataUnavailable = (err: unknown, retryAttempts: number) => {
    expect(err).toBeInstanceOf(McpError);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'data_unavailable', retryable: true, retryAttempts },
    });
  };

  it.each([
    [500, 'Internal Server Error'],
    [503, 'Service Unavailable'],
    [504, 'Gateway Timeout'],
  ])(
    'declares HTTP %i (%s) data_unavailable after 4 attempts, the exhausted form keeping the reason',
    async (status) => {
      answer(() =>
        Promise.resolve(
          new Response(
            `<html><body>upstream detail from ${MIRROR_HOST} for /data/dataflow</body></html>`,
            { status },
          ),
        ),
      );

      const err = await failedRequest();

      expectDataUnavailable(err, 4);
      expect((err as McpError).data?.status).toBe(status);
      expect((err as McpError).message).toBe(`IMF data request failed with HTTP ${status}.`);
      expect(fetchStub).toHaveBeenCalledTimes(4);
      expectNoLeak(err);
    },
  );

  it('declares HTTP 429 rate_limited after 4 attempts, carrying the Retry-After the portal sent', async () => {
    answer(() =>
      Promise.resolve(
        new Response(`slow down, ${MIRROR_HOST}`, { status: 429, headers: { 'Retry-After': '2' } }),
      ),
    );

    const err = await failedRequest();

    expect(err).toBeInstanceOf(McpError);
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: {
        reason: 'rate_limited',
        retryable: true,
        retryAfter: 2,
        retryAttempts: 4,
        status: 429,
      },
    });
    expect(fetchStub).toHaveBeenCalledTimes(4);
    expectNoLeak(err);
  });

  it('declares a 429 with no Retry-After rate_limited with no retryAfter', async () => {
    answer(() => Promise.resolve(new Response('slow down', { status: 429 })));

    const err = await failedRequest();

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'rate_limited', retryable: true },
    });
    expect((err as McpError).data).not.toHaveProperty('retryAfter');
  });

  it('keeps rate_limited and its retryAfter when the wait it names outlasts the call budget', async () => {
    answer(() =>
      Promise.resolve(new Response('slow down', { status: 429, headers: { 'Retry-After': '20' } })),
    );

    const err = await failedRequest();

    // Attempts at 0, 20, and 40 s; a fourth 20 s wait would end past 45 s.
    expect(err).toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'rate_limited', retryable: true, retryAfter: 20 },
    });
    expect(fetchStub).toHaveBeenCalledTimes(3);
  });

  it('reports a network failure without naming the host', async () => {
    answer(() => Promise.reject(new TypeError(`fetch failed: ${MIRROR_HOST} ECONNREFUSED`)));

    const err = await failedRequest();

    expect(err).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    expectDataUnavailable(err, 4);
    expect(fetchStub).toHaveBeenCalledTimes(4);
    expectNoLeak(err);
  });

  it('reports a request that never answers as data_unavailable at the call budget, without naming the host', async () => {
    answer(
      (init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );

    const err = await failedRequest();

    // Was Timeout after four 30 s attempts (~127 s); the 45 s call budget stops it at two (#70).
    expectDataUnavailable(err, 2);
    expect(fetchStub).toHaveBeenCalledTimes(2);
    expectNoLeak(err);
  });

  it('declares per-attempt timeouts that exhaust the retries data_unavailable', async () => {
    svc = new ImfSdmxService({} as AppConfig, {} as StorageService, PRIVATE_BASE_URL, 5_000);
    answer(
      (init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );

    const err = await failedRequest();

    expectDataUnavailable(err, 4);
    expect((err as McpError).message).toBe('IMF data request timed out.');
    expect(fetchStub).toHaveBeenCalledTimes(4);
    expectNoLeak(err);
  });

  it('declares a 200 carrying an HTML page instead of JSON data_unavailable', async () => {
    answer(() =>
      Promise.resolve(
        new Response(`<html><body>maintenance on ${MIRROR_HOST}</body></html>`, { status: 200 }),
      ),
    );

    const err = await failedRequest();

    expectDataUnavailable(err, 4);
    expect(fetchStub).toHaveBeenCalledTimes(4);
    expectNoLeak(err);
  });

  it('reports a caller cancellation as RequestCancelled without naming the host', async () => {
    const controller = new AbortController();
    answer(
      (init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          controller.abort();
        }),
    );

    const err = await failedRequest(controller.signal);

    expect(err).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expectNoLeak(err);
  });

  it('reports a caller cancellation during retry backoff as RequestCancelled, with no further attempt', async () => {
    const controller = new AbortController();
    answer(() => {
      // Lands inside the first backoff, which waits 750–1,250 ms with jitter.
      setTimeout(() => controller.abort(), 500);
      return Promise.resolve(new Response('busy', { status: 503 }));
    });

    const err = await failedRequest(controller.signal);

    expect(err).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect((err as McpError).data?.reason).toBeUndefined();
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expectNoLeak(err);
  });
});

// --- #70: one budget per tool call, shared by every upstream read it chains ------

describe('ImfSdmxService per-call budget (#70)', () => {
  const BASE_URL = 'https://api.imf.org/external/sdmx/3.0';
  const ORIGIN = new URL(BASE_URL).origin;
  type Route = 'catalog' | 'dsd' | 'fallback' | 'data' | 'probe' | 'availability';
  type Respond = (init?: RequestInit) => Promise<Response>;

  let svc: ImfSdmxService;
  let calls: Record<Route, number>;
  let routes: Record<Route, Respond>;

  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

  /** Answers after `ms` of the fake clock, or rejects with the request signal's reason if it aborts first. */
  const answersAfter =
    (ms: number, respond: () => Response): Respond =>
    (init) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(respond()), ms);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(init.signal?.reason);
        });
      });

  /** A portal that accepts the request and never answers. */
  const never: Respond = (init) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
      '@cyanheads/mcp-ts-core/utils',
    );
    fetchWithTimeout.mockReset();
    fetchWithTimeout.mockImplementation(actual.fetchWithTimeout);
    calls = { catalog: 0, dsd: 0, fallback: 0, data: 0, probe: 0, availability: 0 };
    routes = {
      catalog: () => Promise.resolve(json(WEO34_DATAFLOW_LIST)),
      dsd: () => Promise.resolve(json(WEO34_DSD)),
      fallback: () => Promise.resolve(new Response(null, { status: 204 })),
      data: () => Promise.resolve(json(weo34Suppressed())),
      probe: () => Promise.resolve(json(weo34Probe())),
      availability: () => Promise.resolve(new Response('<unusable/>', { status: 200 })),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== ORIGIN) {
          return Promise.reject(new Error(`unexpected fetch to ${url.origin}`));
        }
        const route: Route = url.pathname.includes('/availableconstraint/')
          ? 'availability'
          : url.pathname.includes('/structure/datastructure/')
            ? 'dsd'
            : /\/structure\/dataflow\/[^/]+\//.test(url.pathname)
              ? 'fallback'
              : url.pathname.endsWith('/structure/dataflow')
                ? 'catalog'
                : url.searchParams.get('measures') === 'none'
                  ? 'probe'
                  : 'data';
        calls[route]++;
        return routes[route](init);
      }),
    );
    vi.useFakeTimers();
    svc = new ImfSdmxService({} as AppConfig, {} as StorageService, BASE_URL, 30_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /**
   * Runs `run` to settlement on the fake clock and reports how far the clock had
   * moved when it settled — the time a client would have waited.
   */
  const settle = async <T>(run: () => Promise<T>) => {
    const startedAt = Date.now();
    let settledAt = Number.NaN;
    const outcome = run().then(
      (value) => {
        settledAt = Date.now();
        return { value, error: undefined };
      },
      (error: unknown) => {
        settledAt = Date.now();
        return { value: undefined, error };
      },
    );
    await vi.runAllTimersAsync();
    return { ...(await outcome), elapsedMs: settledAt - startedAt };
  };

  const fetchData = (ctx: ReturnType<typeof createMockContext>, key = 'USA.NGDPD.A') =>
    svc.fetchData('IMF.RES', 'WEO', '9.0.0', key, undefined, undefined, ctx, ctx.signal);

  it('settles a never-answering data request at the budget, after 2 attempts, as data_unavailable', async () => {
    routes.data = never;

    const { error, elapsedMs } = await settle(() =>
      fetchData(createMockContext({ tenantId: 'test' })),
    );

    // Attempt 1 runs its full 30 s; attempt 2 gets the 14 s left after backoff.
    expect(elapsedMs).toBe(45_000);
    expect(calls.data).toBe(2);
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'data_unavailable', retryable: true, retryAttempts: 2 },
    });
    expect((error as McpError).message).toBe(
      'IMF data request did not finish within the 45-second budget for one call.',
    );
  });

  it('still rescues a request that succeeds on its second attempt', async () => {
    let attempt = 0;
    routes.data = (init) =>
      ++attempt === 1 ? never(init) : Promise.resolve(json(weo34Suppressed()));

    const { value, error, elapsedMs } = await settle(() =>
      fetchData(createMockContext({ tenantId: 'test' })),
    );

    expect(error).toBeUndefined();
    expect(value?.observations).toHaveLength(2);
    expect(calls.data).toBe(2);
    expect(elapsedMs).toBeGreaterThanOrEqual(30_750);
    expect(elapsedMs).toBeLessThan(45_000);
  });

  it('still succeeds when a slow portal answers inside the budget', async () => {
    routes.data = answersAfter(29_000, () => json(weo34Suppressed()));

    const { value, error, elapsedMs } = await settle(() =>
      fetchData(createMockContext({ tenantId: 'test' })),
    );

    expect(error).toBeUndefined();
    expect(value?.observations).toHaveLength(2);
    expect(elapsedMs).toBe(29_000);
    expect(calls.data).toBe(1);
  });

  it('shares one budget across the catalog, structure, and data reads of one call', async () => {
    routes.catalog = answersAfter(20_000, () => json(WEO34_DATAFLOW_LIST));
    routes.dsd = answersAfter(20_000, () => json(WEO34_DSD));
    routes.data = never;
    const ctx = createMockContext({ tenantId: 'test' });

    const { error, elapsedMs } = await settle(async () => {
      await svc.fetchDataflowStructure('WEO', undefined, undefined, ctx);
      return fetchData(ctx);
    });

    // The data request had the last 5 s, so it gets one attempt and no retry.
    expect(elapsedMs).toBe(45_000);
    expect(calls).toMatchObject({ catalog: 1, dsd: 1, data: 1 });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'data_unavailable', retryable: true },
    });
  });

  it('gives a second data request in the same call — the latest-N re-fetch — only what is left', async () => {
    routes.data = answersAfter(29_000, () => json(weo34Suppressed()));
    const ctx = createMockContext({ tenantId: 'test' });

    const { error, elapsedMs } = await settle(async () => {
      await fetchData(ctx);
      routes.data = never;
      return fetchData(ctx);
    });

    expect(elapsedMs).toBe(45_000);
    expect(calls.data).toBe(2);
    expect(error).toMatchObject({ data: { reason: 'data_unavailable' } });
  });

  it('sends nothing for a read that starts once the budget is spent', async () => {
    routes.catalog = never;
    const ctx = createMockContext({ tenantId: 'test' });

    const catalog = await settle(() => svc.fetchDataflows(ctx));
    expect(catalog.elapsedMs).toBe(45_000);
    expect(calls.catalog).toBe(2);
    // Retryable, as every tool's contract declares the reason.
    expect(catalog.error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'dataflow_list_unavailable', retryable: true },
    });

    const data = await settle(() => fetchData(ctx));
    expect(data.elapsedMs).toBe(0);
    expect(calls.data).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(data.error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'data_unavailable', retryable: true },
    });
  });

  it('fails a hung structure read as structure_unavailable at the budget, with no fallback request', async () => {
    routes.dsd = never;

    const { error, elapsedMs } = await settle(() =>
      svc.fetchDataflowStructure(
        'WEO',
        undefined,
        undefined,
        createMockContext({ tenantId: 'test' }),
      ),
    );

    expect(elapsedMs).toBe(45_000);
    expect(calls).toMatchObject({ catalog: 1, dsd: 2, fallback: 0 });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'structure_unavailable' },
    });
  });

  it('cuts the dimension-group probe at the budget and discloses it, keeping the observations', async () => {
    routes.catalog = answersAfter(20_000, () => json(WEO34_DATAFLOW_LIST));
    routes.dsd = answersAfter(20_000, () => json(WEO34_DSD));
    routes.data = answersAfter(4_000, () => json(weo34Suppressed()));
    routes.probe = never;
    const ctx = createMockContext({ tenantId: 'test' });

    const { value, error, elapsedMs } = await settle(async () => {
      await svc.fetchDataflowStructure('WEO', undefined, undefined, ctx);
      return fetchData(ctx, 'USA.NGDP_RPCH+NGDPD.A');
    });

    // The probe's own 10 s cap would have run to 54 s; the budget ends it at 45 s.
    expect(error).toBeUndefined();
    expect(elapsedMs).toBe(45_000);
    expect(calls.probe).toBe(1);
    expect(value?.observations).toHaveLength(2);
    expect(value?.unresolvedAttributes).toEqual({
      concepts: ['unit'],
      widenedKey: 'USA.NGDP_RPCH+NGDPD.*',
      widenedDimension: 'FREQUENCY',
    });
  });

  it('keeps a caller cancellation as RequestCancelled at once, never data_unavailable', async () => {
    const caller = new AbortController();
    routes.data = (init) => {
      setTimeout(() => caller.abort(), 5_000);
      return never(init);
    };

    const { error, elapsedMs } = await settle(() =>
      fetchData(createMockContext({ tenantId: 'test', signal: caller.signal })),
    );

    expect(elapsedMs).toBe(5_000);
    expect(calls.data).toBe(1);
    expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect((error as McpError).data?.reason).toBeUndefined();
  });

  /** A request the caller cancels 5 s in, while the portal has not yet answered. */
  const cancelledAfter5s =
    (caller: AbortController): Respond =>
    (init) => {
      setTimeout(() => caller.abort(), 5_000);
      return never(init);
    };

  it('keeps a caller cancellation during the catalog read as RequestCancelled, never dataflow_list_unavailable', async () => {
    const caller = new AbortController();
    routes.catalog = cancelledAfter5s(caller);

    const { error, elapsedMs } = await settle(() =>
      svc.fetchDataflows(createMockContext({ tenantId: 'test', signal: caller.signal })),
    );

    expect(elapsedMs).toBe(5_000);
    expect(calls.catalog).toBe(1);
    expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect((error as McpError).data?.reason).toBeUndefined();
  });

  it('keeps a caller cancellation during the structure read as RequestCancelled, with no fallback request', async () => {
    const caller = new AbortController();
    routes.dsd = cancelledAfter5s(caller);

    const { error, elapsedMs } = await settle(() =>
      svc.fetchDataflowStructure(
        'WEO',
        undefined,
        undefined,
        createMockContext({ tenantId: 'test', signal: caller.signal }),
      ),
    );

    expect(elapsedMs).toBe(5_000);
    expect(calls).toMatchObject({ catalog: 1, dsd: 1, fallback: 0 });
    expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect((error as McpError).data?.reason).toBeUndefined();
  });

  it('keeps a caller cancellation during the structure fallback as RequestCancelled', async () => {
    const caller = new AbortController();
    routes.dsd = () => Promise.resolve(new Response(null, { status: 204 }));
    routes.fallback = cancelledAfter5s(caller);

    const { error, elapsedMs } = await settle(() =>
      svc.fetchDataflowStructure(
        'WEO',
        undefined,
        undefined,
        createMockContext({ tenantId: 'test', signal: caller.signal }),
      ),
    );

    expect(elapsedMs).toBe(5_000);
    expect(calls).toMatchObject({ catalog: 1, dsd: 1, fallback: 1 });
    expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect((error as McpError).data?.reason).toBeUndefined();
  });

  it('fails structure_unavailable as retryable, as every contract declares it', async () => {
    routes.dsd = () => Promise.resolve(new Response('not json', { status: 200 }));
    routes.fallback = () => Promise.resolve(new Response('not json', { status: 200 }));

    const { error } = await settle(() =>
      svc.fetchDataflowStructure(
        'WEO',
        undefined,
        undefined,
        createMockContext({ tenantId: 'test' }),
      ),
    );

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'structure_unavailable', retryable: true },
    });
  });

  it('fails a structure that decodes to nothing as retryable structure_unavailable', async () => {
    routes.dsd = () => Promise.resolve(json({ data: { dataStructures: [] } }));

    const { error } = await settle(() =>
      svc.fetchDataflowStructure(
        'WEO',
        undefined,
        undefined,
        createMockContext({ tenantId: 'test' }),
      ),
    );

    // The DSD answered, so the fallback is not tried.
    expect(calls).toMatchObject({ dsd: 1, fallback: 0 });
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'structure_unavailable', retryable: true },
    });
  });

  const WEO_FLOW = { agencyId: 'IMF.RES', id: 'WEO', version: '9.0.0' };

  it('rethrows a caller cancellation during the availability lookup instead of degrading to null', async () => {
    const caller = new AbortController();
    routes.availability = cancelledAfter5s(caller);

    const { value, error, elapsedMs } = await settle(() =>
      svc.fetchAvailabilityConstraint(
        WEO_FLOW,
        'USA',
        createMockContext({ tenantId: 'test', signal: caller.signal }),
      ),
    );

    expect(elapsedMs).toBe(5_000);
    expect(calls.availability).toBe(1);
    expect(value).toBeUndefined();
    expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });

  it('still degrades a failed availability lookup to null', async () => {
    routes.availability = () => Promise.resolve(new Response('busy', { status: 503 }));

    const { value, error } = await settle(() =>
      svc.fetchAvailabilityConstraint(WEO_FLOW, 'USA', createMockContext({ tenantId: 'test' })),
    );

    expect(calls.availability).toBe(1);
    expect(error).toBeUndefined();
    expect(value).toBeNull();
  });

  it('keeps a caller cancellation during the dataflow-wide availability read as RequestCancelled, never availability_unavailable', async () => {
    const caller = new AbortController();
    routes.availability = cancelledAfter5s(caller);

    const { error, elapsedMs } = await settle(() =>
      svc.fetchDataflowAvailability(
        WEO_FLOW,
        createMockContext({ tenantId: 'test', signal: caller.signal }),
      ),
    );

    expect(elapsedMs).toBe(5_000);
    expect(calls.availability).toBe(1);
    expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect((error as McpError).data?.reason).toBeUndefined();
  });
});

// --- #87: an HTTP 200 is an answer only when it carries what its reader needs ------

describe('ImfSdmxService unusable HTTP 200 bodies (#87)', () => {
  type Route = 'catalog' | 'dsd' | 'data' | 'probe' | 'availability';
  const WEO_FLOW = { agencyId: 'IMF.RES', id: 'WEO', version: '9.0.0' };
  const ONE_SERIES = {
    data: {
      dataSets: [
        {
          structure: 0,
          series: { '0:0:0': { attributes: [], observations: { '0': ['39960668439000'] } } },
        },
      ],
      structures: [
        {
          dimensions: {
            series: [
              { id: 'COUNTRY', values: [{ id: 'USA' }] },
              { id: 'INDICATOR', values: [{ id: 'NGDPD' }] },
              { id: 'FREQUENCY', values: [{ id: 'A' }] },
            ],
            observation: [{ id: 'TIME_PERIOD', values: [{ value: '2031' }] }],
          },
        },
      ],
    },
  };

  /** Valid JSON that is no SDMX answer to anything, with the body text no client may see. */
  const UPSTREAM_TEXT = 'mirror-node-7';
  const NOT_SDMX: Array<[string, unknown]> = [
    ['an errors envelope', { errors: [{ code: 500, message: `busy on ${UPSTREAM_TEXT}` }] }],
    ['null', null],
    ['a string', UPSTREAM_TEXT],
    ['a number', 42],
    ['an array', [ONE_SERIES]],
    ['an empty object', {}],
    ['null data', { data: null }],
    ['empty data', { data: {} }],
  ];

  let svc: ImfSdmxService;
  let calls: Record<Route, number>;
  /** Bodies served in turn per route; the last one repeats. */
  let bodies: Record<Route, unknown[]>;

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
      '@cyanheads/mcp-ts-core/utils',
    );
    fetchWithTimeout.mockReset();
    fetchWithTimeout.mockImplementation(actual.fetchWithTimeout);
    calls = { catalog: 0, dsd: 0, data: 0, probe: 0, availability: 0 };
    bodies = {
      catalog: [WEO34_DATAFLOW_LIST],
      dsd: [WEO34_DSD],
      data: [ONE_SERIES],
      probe: [weo34Probe()],
      availability: [''],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const route: Route = url.pathname.includes('/availableconstraint/')
          ? 'availability'
          : url.pathname.endsWith('/structure/dataflow')
            ? 'catalog'
            : url.pathname.includes('/structure/')
              ? 'dsd'
              : url.searchParams.get('measures') === 'none'
                ? 'probe'
                : 'data';
        const queue = bodies[route];
        const body = queue[Math.min(calls[route]++, queue.length - 1)];
        return Promise.resolve(
          route === 'availability' ? new Response(String(body)) : Response.json(body),
        );
      }),
    );
    vi.useFakeTimers();
    svc = new ImfSdmxService({} as AppConfig, {} as StorageService, PRIVATE_BASE_URL, 30_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** A context whose `error` log arguments are kept, since their text reaches the client. */
  const loggedContext = () => {
    const ctx = createMockContext({ tenantId: 'test' });
    const logError = vi.spyOn(ctx.log, 'error');
    const logged = () =>
      JSON.stringify([
        (ctx.log as MockContextLogger).calls,
        logError.mock.calls.map(([message, error, data]) => [message, String(error), data]),
      ]);
    return { ctx, logged };
  };

  const settle = async <T>(run: () => Promise<T>) => {
    const outcome = run().then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error }),
    );
    await vi.runAllTimersAsync();
    return outcome;
  };

  const fetchData = (ctx: ReturnType<typeof createMockContext>, key = 'USA.NGDPD.A') =>
    svc.fetchData('IMF.RES', 'WEO', '9.0.0', key, undefined, undefined, ctx);

  describe('the catalog', () => {
    it.each([
      ...NOT_SDMX,
      ['an empty dataflow list', { data: { dataflows: [] } }],
      ['a dataflow list that is no array', { data: { dataflows: { id: 'WEO' } } }],
    ])(
      'fails %s as dataflow_list_unavailable after 4 requests, caching nothing',
      async (_, body) => {
        bodies.catalog = [body, body, body, body, WEO34_DATAFLOW_LIST];
        const { ctx, logged } = loggedContext();

        const { error } = await settle(() => svc.fetchDataflows(ctx));

        expect(calls.catalog).toBe(4);
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          message:
            'IMF dataflow catalog is unavailable — the upstream SDMX structure endpoint did not return a usable response.',
          data: {
            reason: 'dataflow_list_unavailable',
            retryable: true,
            recovery: {
              hint: 'Retry in a few moments. The IMF SDMX 3.0 portal is intermittently unavailable; if it keeps failing the upstream service is down.',
            },
          },
        });
        expect(serializeError(error)).not.toContain(UPSTREAM_TEXT);
        expect(logged()).not.toContain(UPSTREAM_TEXT);

        // Nothing was cached, so the next call on the same tenant state asks again and finds WEO.
        const { value } = await settle(() => svc.fetchDataflows(ctx));
        expect(calls.catalog).toBe(5);
        expect(value?.map(({ id }) => id)).toEqual(['WEO']);
      },
    );

    it('succeeds on a good body after a bad one, and caches that', async () => {
      bodies.catalog = [{ errors: [{ code: 500 }] }, WEO34_DATAFLOW_LIST];
      const ctx = createMockContext({ tenantId: 'test' });

      const { value } = await settle(() => svc.fetchDataflows(ctx));
      expect(value?.map(({ id }) => id)).toEqual(['WEO']);
      expect(calls.catalog).toBe(2);

      await settle(() => svc.fetchDataflows(ctx));
      expect(calls.catalog).toBe(2);
    });
  });

  describe('the data request', () => {
    const [dataset] = ONE_SERIES.data.dataSets;
    const [structure] = ONE_SERIES.data.structures;
    const { series, observation } = structure!.dimensions;
    const withStructures = (structures: unknown) => ({ data: { dataSets: [dataset], structures } });

    it.each([
      ...NOT_SDMX,
      ['an empty dataset list', { data: { dataSets: [], structures: [structure] } }],
      ['a null dataset', { data: { dataSets: [null], structures: [structure] } }],
      ['a dataset list that is no array', { data: { dataSets: dataset, structures: [structure] } }],
      ['a dataset with no structures', { data: { dataSets: [dataset] } }],
      ['a dataset beside an empty structure list', withStructures([])],
      [
        'a dataset pointing past the structures it shipped with',
        { data: { dataSets: [{ ...dataset, structure: 1 }], structures: [structure] } },
      ],
      ['a structure without dimensions', withStructures([{ attributes: {} }])],
      ['a structure without series dimensions', withStructures([{ dimensions: { observation } }])],
      [
        'an empty series-dimension list',
        withStructures([{ dimensions: { series: [], observation } }]),
      ],
      ['a structure without a time dimension', withStructures([{ dimensions: { series } }])],
      [
        'an empty time-dimension list',
        withStructures([{ dimensions: { series, observation: [] } }]),
      ],
    ])('fails %s as data_unavailable after 4 requests', async (_, body) => {
      bodies.data = [body];
      const { ctx, logged } = loggedContext();

      const { value, error } = await settle(() => fetchData(ctx));

      expect(value).toBeUndefined();
      expect(calls.data).toBe(4);
      expect(error).toBeInstanceOf(McpError);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'IMF API response carried no SDMX data (data query) (failed after 4 attempts)',
      });
      expect((error as McpError).data).toEqual({
        reason: 'data_unavailable',
        retryable: true,
        retryAttempts: 4,
      });
      expect(serializeError(error)).not.toContain(UPSTREAM_TEXT);
      expect(logged()).not.toContain(UPSTREAM_TEXT);
    });

    it('succeeds on a good body after a bad one', async () => {
      bodies.data = [{ errors: [{ code: 500 }] }, ONE_SERIES];

      const { value } = await settle(() => fetchData(createMockContext({ tenantId: 'test' })));

      expect(calls.data).toBe(2);
      expect(value?.observations).toEqual([
        { series_key: 'USA.NGDPD.A', time_period: '2031', value: 39960668439000, status: null },
      ]);
    });

    it('reads the structure the dataset points to, not the first one', async () => {
      bodies.data = [
        {
          data: {
            dataSets: [{ ...dataset, structure: 1 }],
            structures: [{ attributes: {} }, structure],
          },
        },
      ];

      const { value } = await settle(() => fetchData(createMockContext({ tenantId: 'test' })));

      expect(calls.data).toBe(1);
      expect(value?.observations[0]?.series_key).toBe('USA.NGDPD.A');
    });

    // The portal's answer for WEO ASM.NGDP_RPCH.A and for every key of CPI_2026_MAY_VINTAGE.
    it('keeps a dataset with no series key an empty answer, asked for once', async () => {
      bodies.data = [{ data: { dataSets: [{ structure: 0 }], structures: [structure] } }];

      const { value } = await settle(() => fetchData(createMockContext({ tenantId: 'test' })));

      expect(calls.data).toBe(1);
      expect(value?.observations).toEqual([]);
    });
  });

  it.each([
    ...NOT_SDMX,
    ['a dataset with no structures', { data: { dataSets: [{ dimensionGroupAttributes: {} }] } }],
  ])('leaves the group probe answering %s unresolved, sent once', async (_, body) => {
    bodies.data = [weo34Suppressed()];
    bodies.probe = [body];
    const { ctx, logged } = loggedContext();

    const { value } = await settle(() => fetchData(ctx, 'USA.NGDP_RPCH+NGDPD.A'));

    expect(calls).toMatchObject({ data: 1, probe: 1 });
    expect(value?.observations).toHaveLength(2);
    expect(value?.unresolvedAttributes).toEqual({
      concepts: ['unit'],
      widenedKey: 'USA.NGDP_RPCH+NGDPD.*',
      widenedDimension: 'FREQUENCY',
    });
    expect(logged()).not.toContain(UPSTREAM_TEXT);
  });

  describe('the availability behind no_data', () => {
    it.each([
      '<error>busy</error>',
      '',
      '{"errors":[{"code":500}]}',
      '<com:Annotation id="series_count"><com:AnnotationTitle>many</com:AnnotationTitle></com:Annotation>',
      '<com:KeyValue id="COUNTRY"><com:Value>USA</com:Value></com:KeyValue>',
      '<com:Annotation id="series_count"/><com:Annotation id="obs_count"><com:AnnotationTitle>7</com:AnnotationTitle></com:Annotation>',
      '<com:Annotation id="series_count"></com:Annotation><com:Annotation id="obs_count"><com:AnnotationTitle>7</com:AnnotationTitle></com:Annotation>',
    ])('reads %s, which has no series count, as unknown coverage', async (body) => {
      bodies.availability = [body];

      const { value, error } = await settle(() =>
        svc.fetchAvailabilityConstraint(WEO_FLOW, 'USA', createMockContext({ tenantId: 'test' })),
      );

      expect(error).toBeUndefined();
      expect(value).toBeNull();
    });

    it('keeps a series count of 0 as coverage the portal established', async () => {
      bodies.availability = [availabilityXml(0, {})];

      const { value } = await settle(() =>
        svc.fetchAvailabilityConstraint(WEO_FLOW, 'ASM', createMockContext({ tenantId: 'test' })),
      );

      expect(value).toMatchObject({ series_count: 0, available_codes: {} });
    });
  });

  describe('the structure', () => {
    const fetchStructure = (ctx = createMockContext({ tenantId: 'test' })) =>
      svc.fetchDataflowStructure('WEO', undefined, undefined, ctx);

    it.each(NOT_SDMX)('still fails %s as structure_unavailable', async (_, body) => {
      bodies.dsd = [body];

      const { error } = await settle(() => fetchStructure());

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'structure_unavailable', retryable: true },
      });
    });

    it.each([
      ['no component list', undefined],
      ['an empty dimension list', { dimensionList: { dimensions: [] } }],
    ])('fails one with %s the same way and does not cache it', async (_, components) => {
      bodies.dsd = [
        { data: { dataStructures: [{ id: 'DSD_WEO', dataStructureComponents: components }] } },
        WEO34_DSD,
      ];
      const ctx = createMockContext({ tenantId: 'test' });

      const { error } = await settle(() => fetchStructure(ctx));
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'structure_unavailable', retryable: true },
      });

      const { value } = await settle(() => fetchStructure(ctx));
      expect(calls.dsd).toBe(2);
      expect(value?.keyFormat).toBe('COUNTRY.INDICATOR.FREQUENCY');
    });
  });
});

// --- #90: the release dates and note ride the data request ------------------------

describe('ImfSdmxService.fetchData release metadata (#90)', () => {
  const DATA_URL = `${PRIVATE_BASE_URL}/data/dataflow/IMF.STA/COFER/7.0.1/${COFER_KEY}`;
  /** `attributes=` naming every structure attribute and both dates, as sent. */
  const DATES_LIST = `attributes=${[...COFER_ATTRIBUTE_IDS, 'PUBLICATION_DATE', 'UPDATE_DATE'].join('%2C')}`;
  let svc: ImfSdmxService;

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
      '@cyanheads/mcp-ts-core/utils',
    );
    fetchWithTimeout.mockReset();
    fetchWithTimeout.mockImplementation(actual.fetchWithTimeout);
    vi.useFakeTimers();
    svc = new ImfSdmxService({} as AppConfig, {} as StorageService, PRIVATE_BASE_URL, 30_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const settle = async <T>(run: () => Promise<T>) => {
    const outcome = run().then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error }),
    );
    await vi.runAllTimersAsync();
    return outcome;
  };

  /**
   * One data request under the structure the portal serves, read the way the query
   * tool does: structure first, then the data with it.
   */
  const query = async (
    answers: { structure?: unknown; data?: UpstreamAnswer },
    options: {
      notes?: boolean;
      start?: string;
      end?: string;
      lastN?: number;
      signal?: AbortSignal;
    } = {},
  ) => {
    const received = stubUpstream({
      catalog: answerJson(COFER_CATALOG),
      structure: answerJson(answers.structure ?? COFER_STRUCTURE),
      data: answers.data ?? answerCofer(),
    });
    const ctx = createMockContext({
      tenantId: 'test',
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const { value, error } = await settle(async () => {
      const structure = await svc.fetchDataflowStructure('COFER', undefined, undefined, ctx);
      return svc.fetchData(
        'IMF.STA',
        'COFER',
        '7.0.1',
        COFER_KEY,
        options.start,
        options.end,
        ctx,
        ctx.signal,
        options.lastN,
        options.notes ?? false,
        structure,
      );
    });
    return { value, error, sent: received.data, log: (ctx.log as MockContextLogger).calls };
  };

  describe('the structure', () => {
    const fetchStructure = async (
      answers: Parameters<typeof stubUpstream>[0],
      ctx = createMockContext({ tenantId: 'test' }),
    ) => {
      const received = stubUpstream({ catalog: answerJson(COFER_CATALOG), ...answers });
      const { value } = await settle(() =>
        svc.fetchDataflowStructure('COFER', undefined, undefined, ctx),
      );
      return { value, requests: received.structure.length };
    };

    it('keeps every attribute id, and apart from them the ones attached to the dataset', async () => {
      const { value } = await fetchStructure({ structure: answerJson(COFER_STRUCTURE) });

      expect(value?.attributeIds).toEqual(COFER_ATTRIBUTE_IDS);
      expect(value?.datasetAttributeIds).toEqual([
        'DOI',
        'PUBLICATION_DATE',
        'UPDATE_DATE',
        'METHODOLOGY_NOTES',
      ]);
    });

    it('reports none of either for a structure without an attribute list', async () => {
      const { value } = await fetchStructure({ structure: answerJson(coferStructure({})) });

      expect(value).toMatchObject({ attributeIds: [], datasetAttributeIds: [] });
    });

    it('re-reads a structure cached before the ids were kept, on both paths to it', async () => {
      const ctx = createMockContext({ tenantId: 'test' });
      const stale = { dataflowId: 'COFER', version: '7.0.0', keyFormat: 'STALE', dimensions: [] };
      await ctx.state.set('imf/dsd/v2/IMF.STA/DSD_COFER/7.0.0', stale);
      await ctx.state.set('imf/dsd-fb/v2/IMF.STA/COFER/7.0.1', stale);

      const primary = await fetchStructure({ structure: answerJson(COFER_STRUCTURE) }, ctx);
      expect(primary.requests).toBe(1);
      expect(primary.value?.attributeIds).toEqual(COFER_ATTRIBUTE_IDS);

      const fallbackCtx = createMockContext({ tenantId: 'test' });
      await fallbackCtx.state.set('imf/dsd-fb/v2/IMF.STA/COFER/7.0.1', stale);
      const fallback = await fetchStructure(
        {
          structure: (url) =>
            url.pathname.includes('/datastructure/')
              ? new Response(null, { status: 204 })
              : Response.json(COFER_STRUCTURE),
        },
        fallbackCtx,
      );
      expect(fallback.requests).toBe(2);
      expect(fallback.value?.attributeIds).toEqual(COFER_ATTRIBUTE_IDS);
    });
  });

  it('reads both dates as published from the one data request, which names every attribute', async () => {
    const { value, sent } = await query({});

    expect(sent).toEqual([`${DATA_URL}?${DATES_LIST}`]);
    expect(value).toMatchObject({
      publicationDate: '2026-09-30T13:00:00Z',
      updateDate: '2026-09-30T13:00:00.123456789Z',
    });
    expect(value).not.toHaveProperty('datasetMethodologyNotes');
    expect(value).not.toHaveProperty('releaseMetadataRefused');
  });

  it('names the note only when it is asked for, and returns its whole text', async () => {
    const { value, sent } = await query({}, { notes: true });

    expect(sent).toEqual([`${DATA_URL}?${DATES_LIST}%2CMETHODOLOGY_NOTES`]);
    expect(value?.datasetMethodologyNotes).toBe(COFER_NOTE);
  });

  it('keeps the period bounds and lastNObservations after the list', async () => {
    const { sent } = await query({}, { start: '2025-Q2', end: '2025-Q2', lastN: 1 });

    expect(sent).toEqual([
      `${DATA_URL}?${DATES_LIST}&c%5BTIME_PERIOD%5D=ge%3A2024-12-26%2Ble%3A2026-01-06&lastNObservations=1`,
    ]);
  });

  it('keeps the release attributes out of the series attributes', async () => {
    const { value } = await query({}, { notes: true });

    expect(value?.seriesAttributesByKey).toEqual({
      [COFER_KEY]: { unit: 'PT', scale: '0', decimals: null },
    });
  });

  it.each([
    // COFER_2025_OCT_VINTAGE publishes its dates and a null note.
    [
      'a null note cell',
      { ...COFER_RELEASE, METHODOLOGY_NOTES: null },
      { publicationDate: '2026-09-30T13:00:00Z', datasetMethodologyNotes: null },
    ],
    [
      'null date cells',
      { PUBLICATION_DATE: null, UPDATE_DATE: [null], METHODOLOGY_NOTES: [] },
      { publicationDate: null, updateDate: null, datasetMethodologyNotes: null },
    ],
  ])('reports %s as null', async (_, release, expected) => {
    const { value } = await query({ data: answerCofer(release) }, { notes: true });

    expect(value).toMatchObject(expected);
  });

  // FM and five vintages declare all three and answer without the dataset's attribute row.
  it('reports every value as null when the dataset carries no attribute row', async () => {
    const { value, sent } = await query(
      {
        data: async (url, nth, init) => {
          const body = (await (await answerCofer()(url, nth, init)).json()) as {
            data: { dataSets: Array<{ attributes?: unknown }> };
          };
          delete body.data.dataSets[0]!.attributes;
          return Response.json(body);
        },
      },
      { notes: true },
    );

    expect(sent).toHaveLength(1);
    expect(value).toMatchObject({
      publicationDate: null,
      updateDate: null,
      datasetMethodologyNotes: null,
    });
  });

  describe('which structures get a list', () => {
    const DATE = usage('PUBLICATION_DATE', { none: {} });
    const NOTE = usage('METHODOLOGY_NOTES', { none: {} });

    it.each([
      // NA_MAIN and SDG declare no usages at all.
      ['no usages', { attributes: ['OBS_STATUS'] }, false],
      ['no usages', { attributes: ['OBS_STATUS'] }, true],
      // QNEA-style: a note per country is no dataset note.
      [
        'a country note nobody asked for',
        {
          attributes: ['SCALE'],
          metadataAttributeUsages: [usage('METHODOLOGY_NOTES', { dimensions: ['COUNTRY'] })],
        },
        false,
      ],
      [
        'an update date per observation only',
        {
          attributes: ['SCALE'],
          metadataAttributeUsages: [usage('UPDATE_DATE', { observation: {} })],
        },
        true,
      ],
      [
        'other dataset attributes only',
        { attributes: ['SCALE'], metadataAttributeUsages: [usage('DOI', { none: {} })] },
        true,
      ],
      [
        'a dataset note nobody asked for',
        { attributes: ['SCALE'], metadataAttributeUsages: [NOTE] },
        false,
      ],
    ])('sends the bare request for a structure with %s', async (_, attributeList, notes) => {
      const { value, sent } = await query({ structure: coferStructure(attributeList) }, { notes });

      expect(sent).toEqual([DATA_URL]);
      expect(value).toMatchObject({ publicationDate: null, updateDate: null });
      expect(value?.datasetMethodologyNotes).toBe(notes ? null : undefined);
      expect(value).not.toHaveProperty('releaseMetadataRefused');
    });

    it.each([
      [
        'a country note on request',
        {
          attributes: ['SCALE'],
          metadataAttributeUsages: [usage('METHODOLOGY_NOTES', { dimensions: ['COUNTRY'] })],
        },
        'SCALE%2CMETHODOLOGY_NOTES',
      ],
      [
        'the note alone, on request',
        { attributes: ['SCALE'], metadataAttributeUsages: [NOTE] },
        'SCALE%2CMETHODOLOGY_NOTES',
      ],
      // AI_HUB_AI_ADOPTION: its update date belongs to each observation.
      [
        'the publication date without the update date',
        {
          attributes: ['UNIT_MEASURE_DETAIL'],
          metadataAttributeUsages: [DATE, usage('UPDATE_DATE', { observation: {} })],
        },
        'UNIT_MEASURE_DETAIL%2CPUBLICATION_DATE',
      ],
      // DSD_MOID declares no attribute beside its usages.
      ['a date and no attributes', { metadataAttributeUsages: [DATE] }, 'PUBLICATION_DATE'],
    ])('names %s', async (_, attributeList, list) => {
      const { value, sent } = await query(
        { structure: coferStructure(attributeList) },
        { notes: true },
      );

      expect(sent).toEqual([`${DATA_URL}?attributes=${list}`]);
      expect(value?.updateDate).toBeNull();
    });

    it('sends the bare request when the caller holds no structure', async () => {
      const received = stubUpstream({ data: answerCofer() });
      const ctx = createMockContext({ tenantId: 'test' });

      const { value } = await settle(() =>
        svc.fetchData('IMF.STA', 'COFER', '7.0.1', COFER_KEY, undefined, undefined, ctx),
      );

      expect(received.data).toEqual([DATA_URL]);
      expect(value).toMatchObject({ publicationDate: null, updateDate: null });
    });

    it('keeps attributes=all for WEO, whatever its structure attaches', async () => {
      const received = stubUpstream({ data: answerUnknownAttribute });
      const ctx = createMockContext({ tenantId: 'test' });

      const { error } = await settle(() =>
        svc.fetchData(
          'IMF.RES',
          'WEO',
          '9.0.0',
          'USA.NGDPD.A',
          undefined,
          undefined,
          ctx,
          undefined,
          undefined,
          true,
          { attributeIds: ['SCALE'], datasetAttributeIds: ['PUBLICATION_DATE'] },
        ),
      );

      // Nothing was named, so a refusal is the query's own and is not asked again.
      expect(received.data).toEqual([
        `${PRIVATE_BASE_URL}/data/dataflow/IMF.RES/WEO/9.0.0/USA.NGDPD.A?attributes=all`,
      ]);
      expect(error).toMatchObject({ code: JsonRpcErrorCode.InvalidParams, data: { status: 400 } });
    });
  });

  describe('a refused list', () => {
    /** Refuses the named list, and answers the bare request with `bare`. */
    const refusing =
      (bare: UpstreamAnswer = answerCofer()): UpstreamAnswer =>
      (url, nth, init) =>
        (url.searchParams.has('attributes') ? answerUnknownAttribute : bare)(url, nth, init);

    it('costs the dates and the note, never the observations', async () => {
      const { value, sent, log } = await query(
        { data: refusing() },
        { notes: true, start: '2025', end: '2025', lastN: 2 },
      );

      expect(sent).toEqual([
        `${DATA_URL}?${DATES_LIST}%2CMETHODOLOGY_NOTES&c%5BTIME_PERIOD%5D=ge%3A2024-12-26%2Ble%3A2026-01-06&lastNObservations=2`,
        `${DATA_URL}?c%5BTIME_PERIOD%5D=ge%3A2024-12-26%2Ble%3A2026-01-06&lastNObservations=2`,
      ]);
      expect(value).toMatchObject({
        publicationDate: null,
        updateDate: null,
        datasetMethodologyNotes: null,
        releaseMetadataRefused: true,
      });
      expect(value?.observations.map(({ value: cell }) => cell)).toEqual([56.8, 56.9453430175781]);
      // ctx.log reaches the client.
      expect(JSON.stringify(log)).not.toContain('cannot be found in dsd');
      expect(JSON.stringify(log)).not.toContain('sdmx-mirror.internal.example');
    });

    it('retries the bare request as the query always was', async () => {
      const { value, sent } = await query({
        data: refusing((url, nth, init) =>
          nth === 2 ? new Response('busy', { status: 503 }) : answerCofer()(url, nth, init),
        ),
      });

      expect(sent.slice(1)).toEqual([DATA_URL, DATA_URL]);
      expect(value?.observations).toHaveLength(2);
    });

    it('reports the bare request’s own refusal, sent once', async () => {
      const { error, sent } = await query({ data: answerUnknownAttribute });

      expect(sent).toEqual([`${DATA_URL}?${DATES_LIST}`, DATA_URL]);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        message: 'IMF data request failed with HTTP 400.',
        data: { status: 400 },
      });
      expect(serializeError(error)).not.toContain('cannot be found in dsd');
    });

    it('stays RequestCancelled when the caller cancels before the bare request answers', async () => {
      const caller = new AbortController();
      const { error, sent } = await query(
        {
          data: refusing(
            (_url, _nth, init) =>
              new Promise((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
                caller.abort();
              }),
          ),
        },
        { signal: caller.signal },
      );

      expect(sent).toHaveLength(2);
      expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    });

    it('sends no bare request once the caller has cancelled', async () => {
      const caller = new AbortController();
      const { error, sent } = await query(
        {
          data: (url, nth, init) => {
            caller.abort();
            return answerUnknownAttribute(url, nth, init);
          },
        },
        { signal: caller.signal },
      );

      expect(sent).toHaveLength(1);
      expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    });
  });

  it.each([
    ['the IIS URL-length page', () => new Response(IIS_INVALID_URL_PAGE, { status: 400 })],
    ['HTTP 414', () => new Response(null, { status: 414 })],
    ['HTTP 431', () => new Response(null, { status: 431 })],
  ])('keeps %s key_too_long, after one request', async (_, data) => {
    const { error, sent } = await query({ data });

    expect(sent).toEqual([`${DATA_URL}?${DATES_LIST}`]);
    expect(error).toMatchObject({ data: { reason: 'key_too_long' } });
  });

  it.each([
    ['HTTP 429', () => new Response('slow down', { status: 429 }), 'rate_limited', 4],
    ['HTTP 503', () => new Response('busy', { status: 503 }), 'data_unavailable', 4],
    ['an unreachable portal', () => Promise.reject(new TypeError('down')), 'data_unavailable', 4],
    ['a body without data', () => Response.json({ errors: [] }), 'data_unavailable', 4],
    ['HTTP 404', () => new Response(null, { status: 404 }), undefined, 1],
  ])('never drops the list over %s', async (_, data, reason, requests) => {
    const { error, sent } = await query({ data });

    expect(sent).toEqual(Array.from({ length: requests }, () => `${DATA_URL}?${DATES_LIST}`));
    expect((error as McpError).data?.reason).toBe(reason);
  });
});
