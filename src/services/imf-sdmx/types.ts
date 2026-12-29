/**
 * @fileoverview Domain types for the IMF SDMX 3.0 service.
 * @module services/imf-sdmx/types
 */

import type { WeoGroupAttribute, WeoSeriesAttributes } from './weo-attributes.js';

/** A single dataflow entry from the IMF SDMX structure/dataflow endpoint. */
export interface Dataflow {
  agencyId: string;
  description?: string;
  id: string;
  name: string;
  nameIsFallback?: true;
  /**
   * SDMX URN of the DSD this dataflow references, e.g.
   * `"urn:sdmx:org.sdmx.infomodel.datastructure.DataStructure=IMF.STA:DSD_BOP(24.0+.0)"`.
   * IMF names DSDs independently of the flow (ER → DSD_ER_PUB, IIP → shared
   * DSD_BOP), so this is the authoritative structure reference.
   */
  structure?: string;
  version: string;
}

/** The catalog identity that names one dataflow version: agency, id, and version. */
export type DataflowRef = Pick<Dataflow, 'agencyId' | 'id' | 'version'>;

/** A `dataflow_not_found` message, with a recovery hint when the message already states the fix. */
export interface DataflowMiss {
  /** Present when the id exists under another agency or version, which the message names. */
  hint?: string;
  message: string;
}

/** A single codelist entry: the machine code and human-readable name. */
export interface CodelistEntry {
  definition?: string;
  id: string;
  name: string;
  /** The display name is a code fallback because the IMF supplied no English name. */
  nameIsFallback?: true;
}

/** Exact identity of a maintainable structure artefact. */
export interface ArtefactRef {
  agencyId: string;
  id: string;
  version: string;
}

/** A single dimension in a dataflow's data structure definition. */
export interface Dimension {
  codelist: CodelistEntry[];
  codelistRef?: ArtefactRef;
  id: string;
  name: string;
  position: number;
}

/** Fully-described dataflow including all dimensions and their codelists. */
export interface DataflowStructure {
  agencyId: string;
  /** Ids the structure declares in its attribute list, in order: what a data response carries by default. */
  attributeIds: string[];
  /** The structure declares METHODOLOGY_NOTES on COUNTRY alone. */
  countryMethodologyNotes?: true;
  dataflowId: string;
  /** Ids of the metadata attributes it attaches to the dataset as a whole, sent only when a request names them. */
  datasetAttributeIds: string[];
  description?: string;
  dimensions: Dimension[];
  /**
   * Identifier of the underlying DSD, e.g. `"DSD_BOP"`. Differs from
   * `dataflowId` when the flow references a shared structure (IIP → DSD_BOP).
   */
  dsdId?: string;
  /**
   * Version of the underlying DSD. Differs from `version` (the dataflow's own
   * version) when the flow references a shared or independently-versioned DSD.
   */
  dsdVersion?: string;
  /** Dimension names in keyPosition order, e.g. "COUNTRY.INDICATOR.FREQUENCY" */
  keyFormat: string;
  name: string;
  version: string;
}

/** A decoded observation row. */
export interface Observation {
  /** Populated measures after the first, as published, keyed by measure ID. */
  additional_measures?: Record<string, string>;
  /**
   * The observation's own reference (base) period, exactly as published (`2010A`,
   * `2010M1`). Present only when the observation carries one; never filled in
   * from the series.
   */
  reference_period?: string;
  /** Dot-separated dimension codes for this series, e.g. "USA.NGDP_RPCH.A". */
  series_key: string;
  status: string | null;
  /** Verbatim nonnumeric first measure. Mutually exclusive with a numeric value. */
  text_value?: string;
  time_period: string;
  value: number | null;
}

/**
 * The attributes located on the series row or, failing that, on the dimension
 * group covering the series — and so the ones the group recovery probe can
 * bring back. `reference_period` is read from the series row alone and is
 * deliberately not one of them.
 */
export type GroupedSeriesAttribute =
  'decimals' | 'scale' | 'unit' | 'country_methodology_notes' | WeoGroupAttribute;

/** Attributes carried per-series (unit, scale, decimals, reference period). */
export interface SeriesAttributes extends Partial<WeoSeriesAttributes> {
  decimals: number | null;
  /**
   * Reference (base) period of an index series, exactly as published — free
   * text such as `2010A`, `2010=100`, or `Multiple`. Present only when the
   * series row carries one.
   */
  reference_period?: string;
  /**
   * Power of ten the IMF publishes the series in, as the upstream code (`"9"`
   * billions, `"0"` units). Decoded observation values are in base units.
   */
  scale: string | null;
  unit: string | null;
}

/** What identifies the release a data response came from, as its dataset-level attributes state it. */
export interface ReleaseMetadata {
  /** The note the IMF attaches to the dataset as a whole, or null. Present only when notes were requested. */
  datasetMethodologyNotes?: string | null;
  /** IMF publication date, exactly as published, or null when the response carries none. */
  publicationDate: string | null;
  /** IMF update date, exactly as published, or null when the response carries none. */
  updateDate: string | null;
}

/** Result of a data query, pre-spill. */
export interface DataQueryResult extends ReleaseMetadata {
  /** English notes indexed by country before local period selection. */
  countryMethodologyNotes?: Record<string, string | null>;
  dataflowId: string;
  endPeriod?: string;
  key: string;
  observations: Observation[];
  /**
   * Present when the portal refused the request that named the release metadata
   * and answered without it. Its nulls are then unknown, not unpublished.
   */
  releaseMetadataRefused?: true;
  /**
   * Attributes of the FIRST series decoded. A `+` or `*` key resolves to several
   * series whose unit/scale/decimals differ (WEO's NGDPD is scale 9, NGDP_RPCH
   * scale 0), so this single record describes one of them and must not be applied
   * to the rest — read `seriesAttributesByKey` whenever more than one series came
   * back.
   */
  seriesAttributes: SeriesAttributes;
  /**
   * Attributes of every decoded series, keyed by its decoded series key
   * (`"USA.NGDPD.A"`). One entry per series present in `observations`; a series
   * the upstream payload carries no attributes for maps to all-null.
   */
  seriesAttributesByKey: Record<string, SeriesAttributes>;
  startPeriod?: string;
  /**
   * Present only when the request that recovers suppressed dimension-group
   * attributes fired and failed before a probe response could be read. Absent
   * when no probe fired, and when one answered without a value — that answer
   * confirms the dataflow publishes none.
   */
  unresolvedAttributes?: UnresolvedGroupAttributes;
}

/** Dimension-group attributes a failed recovery probe left unrecovered. */
export interface UnresolvedGroupAttributes {
  /** Attributes left null on the series the suppressed groups describe. */
  concepts: GroupedSeriesAttribute[];
  /** The id of the dimension `widenedKey` matches every code at; present with it. */
  widenedDimension?: string;
  /**
   * The probe's key, with one position widened to `*` — a key the portal
   * answers with these attributes populated. Absent when the structure could
   * not size a position to widen.
   */
  widenedKey?: string;
}

/** Raw SDMX 3.0 JSON response shape (compact format). */
export interface SdmxDataResponse {
  data?: {
    dataSets?: Array<{
      /** Index of this dataset's structure and its dataset-level attribute cells. */
      structure?: number;
      attributes?: unknown[];
      /**
       * Values for the attributes in `SdmxStructure.attributes.dimensionGroup`,
       * keyed by a partial dimension key: one colon-separated slot per dimension
       * the structure declares, in the order `dimensions.series` lists them with
       * the observation dimension last. A slot the attribute's group constrains
       * holds an index into that dimension's `values`; every other slot is empty
       * (`":0::"` on WEO pins INDICATOR and wildcards COUNTRY, FREQUENCY, and
       * TIME_PERIOD). Which slots a key constrains says which relationship it was
       * filed under, so a row is read through the relationship its attribute
       * declares rather than through whichever key happens to match.
       *
       * Each entry is positional against the `dimensionGroup` definition list,
       * exactly as `SdmxSeries.attributes` is against `series` — and, as there, a
       * coded cell arrives as a JSON number. Literal cells can be lists of strings
       * or localized objects as well as scalar text.
       */
      dimensionGroupAttributes?: Record<string, unknown[]>;
      series?: Record<string, SdmxSeries>;
    }>;
    structures?: Array<SdmxStructure>;
  };
}

export interface SdmxSeries {
  /** Positional against `SdmxStructure.attributes.series`; coded cells arrive as JSON numbers. */
  attributes?: Array<string | number | null>;
  /**
   * All declared measures first, then one cell per `SdmxStructure.attributes.observation`
   * entry; coded attribute cells arrive as JSON numbers (`["7.45", null, 0, "T"]`).
   */
  observations?: Record<string, Array<string | number | null>>;
}

export interface SdmxStructure {
  attributes?: {
    dataSet?: SdmxAttributeDef[];
    series?: Array<SdmxAttributeDef>;
    /**
     * Attributes whose DSD relationship names a proper subset of the series-key
     * dimensions. Their values live in `dataSets[].dimensionGroupAttributes`
     * rather than on each series, so one entry covers every series sharing the
     * group. `UNIT` sits here on most of the catalog.
     */
    dimensionGroup?: Array<SdmxAttributeDef>;
    observation?: Array<SdmxAttributeDef>;
  };
  dimensions?: {
    /** Series-level dimensions — values array lists the code for each index position in the series key. */
    series?: Array<SdmxDimensionDef>;
    observation?: Array<SdmxDimensionDef>;
  };
  measures?: { observation?: Array<{ id: string }> };
}

export interface SdmxDimensionDef {
  id: string;
  /** IMF SDMX 3.0 uses `value` for observation dimension values (e.g. time periods);
   *  legacy SDMX 2.1 used `id`. Both are optional to handle either format. */
  values: Array<{ id?: string; value?: string; name?: string }>;
}

export interface SdmxAttributeDef {
  id: string;
  /**
   * The dimensions the attribute is declared against. Absent on a series or
   * observation attribute; on a `dimensionGroup` one it names the proper subset
   * of the series key its values describe, which is what selects the group row
   * that applies to a given series.
   */
  relationship?: { dimensions?: string[] };
  values?: Array<{ id: string; name?: string }>;
}

/**
 * Coverage of a single dimension in an availability constraint.
 *
 * `count` is always the full number of codes the constraint reports; `codes` is
 * the leading slice of them that fits the listing cap. The two are separate
 * fields because the slice on its own reads as the whole set — a caller that
 * does not find its own valid code in an unannotated list concludes the code is
 * uncovered. `codes.length < count` is the signal that more exist; the two are
 * equal when the list is complete.
 */
export interface AvailabilityDimension {
  /** Codes with data, up to the listing cap — a prefix of the set when capped. */
  codes: string[];
  /** Number of codes with data, before any listing cap. */
  count: number;
}

/**
 * Parsed result from the SDMX 2.1 availableconstraint endpoint.
 * Used to enrich no_data errors with actual coverage information.
 */
export interface AvailabilityResult {
  /** Per-dimension coverage that actually has data (from cube region KeyValues). */
  available_codes: Record<string, AvailabilityDimension>;
  /** Total series count for the queried constraint. 0 = code not covered at all. */
  series_count: number;
  /**
   * Last day with data, inclusive, as `YYYY-MM-DD` — the day before the
   * constraint's exclusive `time_period_end` annotation. Null when the
   * annotation is absent or names no calendar day.
   */
  time_period_end: string | null;
  /**
   * First day with data, as `YYYY-MM-DD`, from the constraint's
   * `time_period_start` annotation. Null when it is absent or names no calendar day.
   */
  time_period_start: string | null;
}

/**
 * Uncapped coverage for a key or a whole flow from the SDMX 2.1 availability constraint.
 * Kept separate from AvailabilityResult so no_data recovery retains its
 * deliberately bounded 20-code diagnostic payload.
 */
export interface DataflowAvailabilityResult {
  /** Every code reported for each dimension, without a presentation cap. */
  available_codes: Record<string, string[]>;
  /** Total series in the requested scope. */
  series_count: number;
  /** Last day with data in any series, inclusive — read as on AvailabilityResult. */
  time_period_end: string | null;
  /** First day with data in any series — read as on AvailabilityResult. */
  time_period_start: string | null;
}

/** Raw SDMX structure response shape. */
export interface SdmxStructureResponse {
  data?: {
    dataflows?: Array<{
      id: string;
      agencyID?: string;
      version?: string;
      names?: Record<string, string>;
      descriptions?: Record<string, string>;
      /**
       * SDMX URN string referencing this dataflow's DSD, e.g.
       * `"urn:sdmx:...DataStructure=IMF.STA:DSD_ER_PUB(4.0+.0)"`. The live API
       * returns a string here, not an object.
       */
      structure?: string;
    }>;
    dataStructures?: Array<{
      id: string;
      agencyID?: string;
      version?: string;
      names?: Record<string, string>;
      descriptions?: Record<string, string>;
      dataStructureComponents?: {
        attributeList?: {
          attributes?: Array<{ id: string }>;
          /** Attributes of the IMF's shared metadata structure, each attached at its own level. */
          metadataAttributeUsages?: Array<{
            /** Exactly one key: `none` for the whole dataset, else `dimensions` or `observation`. */
            attributeRelationship: { none?: object; dimensions?: string[]; observation?: object };
            metadataAttributeReference: string;
          }>;
        };
        dimensionList?: {
          dimensions?: Array<{
            id?: string;
            /** String URN in IMF SDMX 3.0 (e.g. "urn:sdmx:...=IMF.RES:CS_WEO(4.0).COUNTRY"). */
            conceptIdentity?: string | { id?: string; urn?: string };
            /** SDMX 3.0 position — IMF returns this field instead of keyPosition. */
            position?: number;
            /** Legacy SDMX 2.1 position field — absent on IMF SDMX 3.0. */
            keyPosition?: number;
            localRepresentation?: {
              /**
               * Codelist URN, e.g.
               * `"urn:sdmx:...Codelist=IMF:CL_AREA(1.17.0)"`. Present on the
               * ESTAT- and IAEG-SDGs-authored structures the IMF portal serves
               * (NA_MAIN, SDG); absent entirely on IMF-authored ones, which
               * carry the reference on the concept instead.
               */
              enumeration?: string;
            };
          }>;
        };
      };
    }>;
    codelists?: Array<{
      id: string;
      agencyID?: string;
      version?: string;
      names?: Record<string, string>;
      codes?: Array<{
        id: string;
        names?: Record<string, string>;
        descriptions?: Record<string, string>;
      }>;
    }>;
    /**
     * Concept schemes shipped by `?references=all`. Each concept carries the
     * dimension's human-readable label and, on IMF-authored structures, the
     * authoritative codelist reference under `coreRepresentation.enumeration`.
     */
    conceptSchemes?: Array<{
      id: string;
      agencyID?: string;
      version?: string;
      concepts?: Array<SdmxConcept>;
    }>;
  };
}

/** A single concept: the dimension's label plus its codelist reference. */
export interface SdmxConcept {
  /**
   * Default representation for this concept. On IMF-authored DSDs the
   * `enumeration` URN here is the only machine-readable codelist reference —
   * the dimension itself carries no `localRepresentation`.
   */
  coreRepresentation?: { enumeration?: string };
  id: string;
  /** Localized labels, keyed by language tag. `codes[]` and `dataflows[]` use the same shape. */
  names?: Record<string, string>;
}
