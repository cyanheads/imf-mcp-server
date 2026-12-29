# imf-mcp-server — Design

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `imf_list_databases` | List IMF SDMX dataflows available on the portal, in ID, agency and version order. Returns id, agencyID, version, name, and a shortened description. Search indicator codes and names across dataflows. | `filter` (optional words, each matched in ID, name, or description), `indicator_filter`, `include_vintages` (bool, default false), `limit` (default 50; one page holds at most 1,000), `offset` (default 0) | `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true` |
| `imf_get_database` | Fetch bounded codelist previews for every dimension, or opt into paged codes with published data. Resolves human terms to SDMX codes ("United States" → USA, "Constant prices" → NGDP_RPCH). Use the returned key format to build queries. | `dataflow_id`, `agency_id` (optional, auto-detected), `version` (optional), `key`, `include_definitions`, `available_only` (bool, default false), `codelist_filter` (optional words, each matched in code ID or name), `dimension_id` (optional exact selector), `limit` (default 50; one page holds at most 5,250), `offset` (requires `dimension_id`), `hierarchy_id` (from that dimension’s `hierarchies`) | `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true` |
| `imf_query_dataset` | Query a dataflow by dimension key (dot-separated codes, e.g. `USA.NGDP_RPCH.A`) over a time range. Returns observations with time, value, and status, plus unit/scale/decimals per series, an index series' reference period where published, and the dataflow's `publication_date` and `update_date`; `last_n_observations` keeps each series' last N. Numeric primary values are in base units. Text and additional measures retain their published form. A `+` key names each requested series that returned nothing in `missing_series`, a page at a time. With DataCanvas, large analytical result sets spill to it with a preview of 20 series' attributes and at most 100 observations, and `output_mode: canvas` explicitly stages any result; without it, or at its canvas cap on an `auto` call without `canvas_id`, all selected observations return inline. | `dataflow_id`, `agency_id`, `version`, `key` (dimension key), `start_period`, `end_period`, `last_n_observations` (any whole number from 1, per series), `include_methodology_notes`, `missing_series_limit` (default 20; at most 5,000), `missing_series_offset` (default 0), `canvas_id` (optional destination), `output_mode` (`auto` or `canvas`) | `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true` |
| `imf_get_lending_arrangements` | Read active commitments across members or one member’s history from IMF Financial Data. | `country` (optional), `as_of` (optional date) | `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true` |
| `imf_dataframe_describe` | List DataCanvas tables and columns staged by a prior `imf_query_dataset` call. Shows table name, row count, and column schema, each column's type as DuckDB spells it (`DECIMAL(10,2)`, `INTEGER[]`). Listed only when DataCanvas is configured, like the other two dataframe tools. | `canvas_id` | `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: false` |
| `imf_dataframe_query` | Run a read-only SQL SELECT against a staged DataCanvas table. Enables multi-country comparisons, time-series aggregation, and cross-indicator joins without hand-rolled loops. | `canvas_id`, `sql` (one SELECT statement; a leading `WITH … SELECT` CTE is accepted) | `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: false` |
| `imf_dataframe_drop` | Remove one staged DataCanvas table or view without affecting other tables on the same canvas. Disabled by default, even with DataCanvas, and retained in the HTML landing-page inventory. | `canvas_id`, `table_name` from `imf_dataframe_describe` | `readOnlyHint: false`, `idempotentHint: true`, `destructiveHint: true`, `openWorldHint: false` |

### Tool Details

#### `imf_list_databases`

**Input constraints:**
- `filter`: string — split on whitespace and commas; a dataflow matches when every word appears, case-insensitively, in its id, name, or **untruncated** description (decision 18), so a term that survives only in the full text still finds its dataflow.
- `indicator_filter` searches code IDs and English labels in the flow's `INDICATOR`, `SERIES` (SDG), `STO` (NA_MAIN), `QUESTION` (CSR), `PRODUCTION_INDEX` (PI) or `SUB_TYPE` (FFS) dimension. It combines with `filter` and `include_vintages` before paging. Use `filter` alone for flows such as CPI without a searchable dimension.
- `limit`: whole number from 1, default 50. One page holds at most 1,000: a larger `limit` returns 1,000 and echoes `requested_limit` and `applied_limit`, and when matches remain the notice opens by naming the per-call maximum (decision 25). `offset`: integer ≥ 0, default 0. Zero, negatives and fractions are rejected.
- Every optional input sent as `""` or whitespace only is unset (decision 26).

**Output:**
- `dataflows`: array of `{ id, agency_id, version, name, description? }` — this page only
- Indicator searches add `indicator_dimension`, `indicator_verified` and up to five `indicator_matches` (`id`, `name`) per returned flow. Only verified matches carry `indicator_match_count`. Continue with `imf_get_database` on that dimension, `available_only=true` and the same text as `codelist_filter`.
- `total_count` counts matching flows before paging, including unverified candidates.
- `returned_count`: length of `dataflows`; `offset`: matches skipped before this page

**Enrichment:**
- `notice`: emitted when the filter matched nothing (names the filter and the unfiltered total, and suggests fewer or shorter words), when `offset` sits past the end of the match set, or when matches remain beyond this page — the last names the exact next `offset`.
- `requested_limit`, `applied_limit`: present only when `limit` exceeded the per-call maximum of 1,000.

**Indicator verification.** A shared DSD can list indicators a particular flow never publishes. The index joins versioned structures, concept schemes and codelists, then checks matching codes against each candidate flow’s own availability. Empty flows and confirmed misses drop out. Unavailable coverage or missing indicator IDs leave unverified candidates. The notice names those flows and any excluded for unresolved metadata. If unresolved metadata prevents a conclusive empty result, the search fails as `indicator_index_unavailable`.

**Paging and description shortening.** Full descriptions can dominate the cost of browsing the catalog.

Two independent cuts apply. Descriptions are truncated to 200 characters with a trailing `…`; nothing is lost, because `imf_get_database` and the `imf://database/{dataflow_id}` resource return the full text for the one dataflow the caller picks, and `filter` still searches the untruncated string. Results are then paged at 50 by default.

A page must be recognizable as a page — that is what `total_count` alongside `returned_count`, the notice naming the next `offset`, and the `showing N–M` heading in `format()` are for. A bare count above a shorter list is how a page gets read as the whole catalog.

Rejected: a `verbose` boolean. Callers can fetch full text once they choose a dataflow.

**Error contract:**
```
errors: [
  { reason: 'indicator_index_unavailable', code: ServiceUnavailable, retryable: true,
    when: 'Indicator metadata is incomplete and there are no matches to return',
    recovery: 'Retry shortly or browse with filter instead.' },
  { reason: 'dataflow_list_unavailable', code: ServiceUnavailable, retryable: true,
    when: 'The IMF SDMX structure endpoint that backs the dataflow catalog did not return a usable response',
    recovery: 'Retry in a few moments; the catalog is cached for an hour once it succeeds.' },
]
```

The service applies the error boundary: a failed catalog fetch is logged with its upstream detail and rethrown as a controlled `serviceUnavailable`. Neither the resolved URL (`IMF_BASE_URL` is configurable and can name a private mirror) nor the upstream response body reaches the client. The three SDMX tools and the database resource declare this reason.

---

#### `imf_get_database`

**Input constraints:**
- `dataflow_id`: string — value from `imf_list_databases`. No structural regex needed (codes are opaque alphanumeric, validated against the live dataflow list). Trimmed and matched case-insensitively, an exact spelling preferred; every downstream request and echo uses the catalog spelling (`weo` → `WEO`). The same resolution serves `imf_query_dataset` and the `imf://database/{dataflow_id}` resource (decision 20).
- `available_only` defaults to false. Set it to true for dataflow-wide coverage or pass `key` to restrict coverage to matching series. A key implies availability mode even with `available_only=false`. Both forms apply `codelist_filter` and paging after coverage selection.
- `key` uses the validation, spelling, notices and exact-grid folding of `imf_query_dataset` (decision 27). For example, `EGY.*.*.*.Q` scopes BOP to quarterly series for Egypt.
- `include_definitions=true` requires `dimension_id`. It adds `definition` where the source codelist supplies a distinct English description, including on hierarchy occurrences. Definitions retain paragraph breaks and do not participate in matching.
- `agency_id`, `version`: optional; auto-detected from the catalog when omitted. A given value is trimmed and matched case-insensitively, and every downstream request uses the catalog spelling. A value no catalog entry carries fails as `dataflow_not_found`, and when the `dataflow_id` exists under another agency or version, the message names them (decision 26).
- `codelist_filter`: optional string — trimmed once, split on whitespace and commas, and matched before paging: a code matches when every word appears, case-insensitively, in its ID or name (decision 18).
- `dimension_id`: optional exact dimension selector. `limit` (whole number from 1, default 50) and `offset` (integer ≥ 0, default 0) are valid only when this selector is present. One page holds at most 5,250 codes, or hierarchy nodes: a larger `limit` returns 5,250, echoes `requested_limit` and `applied_limit`, and `next_offset` names the rest (decision 25).
- Every optional input sent as `""` or whitespace only is unset, so a blank `dimension_id` with a blank `limit` returns the all-dimension preview (decision 26).

**Output:**
- `dataflow_id`, `agency_id`, `version`, `name`, `description`
- `codelist_filter`: string, present only when a filter was applied — echoing it is what separates "your filter matched nothing" from "this codelist could not be resolved", since both render as an empty array
- `available_only`, `series_count`, `time_period_start`, `time_period_end`: present in availability mode, with the canonical `key` when supplied. The two bounds are the first and last days with data in the selected coverage, inclusive, as `YYYY-MM-DD` (`1980-01-01`, `2031-12-31` for `WEO`), or null when the constraint omits one or names no calendar date (decision 31). Every structure dimension remains in the default preview; a constraint-absent dimension has zero available and returned codes.
- `dimension_id`: present when one dimension was selected for paging
- `key_format`: string — dimension names in order, e.g. `"COUNTRY.INDICATOR.FREQUENCY"` (agents must see this to construct keys without re-fetching the DSD)
- `dimensions`: array of `{ id, name, position, codelist, codelist_truncated, available_count?, unfiltered_count, matched_count, returned_count, offset, next_offset? }`. All previews are capped at 50; a selected dimension uses the requested `limit`/`offset`. In availability mode, `available_count` is the pre-filter coverage count, code labels come from the DSD with ID fallback, then `codelist_filter` and paging compose in that order. `codelist_truncated` is true whenever matching entries were omitted before or after the returned page.
- With a selected dimension, `hierarchies` lists the parent hierarchies of its resolved codelist. Use `hierarchy_id` for a depth-first page of occurrences. An occurrence identifies its source codelist and parent because one code can belong to several groups and presentation headings can use a different codelist. Select by ID or `agency:id(version)` to disambiguate. `hierarchy_id` requires `dimension_id` and excludes both `key` and `available_only=true`.

**Enrichment:**
- `notice`: emitted when `codelist_filter` matched nothing in any dimension (names the filter and the unfiltered entry counts, and suggests fewer or shorter words), when a dimension has no resolvable codelist, or when an offset is past the final match. Reaches both `structuredContent` and the `content[]` trailer.
- `requested_limit`, `applied_limit`: present only when `limit` exceeded the per-call maximum of 5,250.

**Codelist resolution.** Each dimension's codelist is resolved from the `?references=all` payload, authoritative references first:

1. The dimension's `localRepresentation.enumeration` Codelist URN — present on the ESTAT- and IAEG-SDGs-authored structures the portal serves (`NA_MAIN`, `SDG`).
2. The `coreRepresentation.enumeration` URN on the concept named by the dimension's `conceptIdentity` — the reference on IMF-authored structures, which carry no `localRepresentation`. This is what resolves the dimensions no naming convention can name: `QNEA`'s `CL_NEA_*` (codelist token differs from the DSD id), `DIP`/`IMTS`'s `COUNTERPART_COUNTRY` (reuses the primary `CL_*_COUNTRY`), and `LS`'s `CL_LS_TYPE_OF_TRANSFORMAtION` (upstream casing typo, cited verbatim in the URN).
3. The naming convention tries `CL_<FLOW>_<DIM>` and its `_PUB` form, then shared `CL_<DIM>` names. It also checks a flow token without `_PUB` and the concept ID where it differs from the dimension.

A URN's version routinely trails the shipped codelist's patch (`CL_CTOT_INDICATOR` cited at `2.0.0`, shipped at `2.0.1`), so lookup widens on each miss: `AGENCY:ID:VERSION` → `AGENCY:ID` → `ID`.

**Error contract:**
```
errors: [
  { reason: 'dataflow_not_found', code: NotFound,
    when: 'dataflow_id matches no catalog dataflow, or none under the agency_id and version given',
    recovery: 'Call imf_list_databases to browse available dataflow IDs, or omit agency_id and version to auto-detect them.' },
  { reason: 'dimension_not_found', code: ValidationError,
    when: 'dimension_id does not match a dimension in the selected dataflow',
    recovery: 'Use an exact dimension ID returned by imf_get_database.' },
  { reason: 'structure_unavailable', code: ServiceUnavailable, retryable: true,
    when: 'api.imf.org returns non-200 on the DSD endpoint, or a structure without dimensions; neither is cached',
    recovery: 'Retry after a short wait; the IMF SDMX 3.0 portal is occasionally slow.' },
  { reason: 'dataflow_list_unavailable', code: ServiceUnavailable, retryable: true,
    when: 'The dataflow catalog that dataflow_id is resolved against could not be fetched',
    recovery: 'Retry in a few moments; the catalog is cached for an hour once it succeeds.' },
  { reason: 'availability_unavailable', code: ServiceUnavailable, retryable: true,
    when: 'The requested availability constraint cannot be fetched or parsed',
    recovery: 'Retry in a few moments; the IMF availability endpoint did not return usable coverage.' },
  { reason: 'hierarchy_unavailable', code: ServiceUnavailable, retryable: true,
    when: 'The hierarchy or its codelist references could not be resolved',
    recovery: 'Retry or omit hierarchy_id for ordinary paging.' },
  { reason: 'hierarchy_not_found', code: NotFound,
    when: 'The dimension advertises no matching hierarchy',
    recovery: 'Use a hierarchy reference advertised for the selected dimension.' },
  { reason: 'hierarchy_ambiguous', code: ValidationError,
    when: 'A bare hierarchy ID matches several references',
    recovery: 'Use the exact agency:id(version) reference.' },
]
```

A scoped request shares `key_dimension_mismatch`, `empty_key_segment`, `wildcard_in_code_list`, `invalid_key_code` and `key_too_long` with `imf_query_dataset`.

---

#### `imf_query_dataset`

**Input constraints:**
- `key`: string — dot-separated dimension codes in DSD `keyPosition` order, one segment per dimension. Use `+` to combine codes at one position (e.g. `USA+GBR.NGDP_RPCH.A`) and `*` to match every code at a position (e.g. `*.NGDP_RPCH.A`). Every position needs a code or a `*`; a blank segment (`USA..A`), or one whose `+` members are all blank (`USA.NGDP_RPCH.+`), is rejected as `empty_key_segment`, and an omitted position is rejected as `key_dimension_mismatch`. The key, each position, and each `+` member are trimmed, empty and repeated `+` members are dropped, and each code resolves case-insensitively to its codelist spelling (`usa.ngdp_rpch.a` → `USA.NGDP_RPCH.A`, `USA++GBR+usa` → `USA+GBR`); the `notice` enrichment names each position that lost a member and the key queried (decision 27). Before the data request, a `*` inside a `+` list is rejected as `wildcard_in_code_list`, and a code missing from its dimension's codelist as `invalid_key_code`, naming the position, the dimension, up to five nearest codes, and the dimension the code belongs to when it is another's (decision 20). `*` and positions whose codelist resolved empty are not checked. A key whose request URL the portal refuses for its length fails as `key_too_long`, naming the longest position (decision 27). Economy codes are the ones the dimension's codelist holds: ISO 3-letter on `COUNTRY` (USA, not US), 2-letter on `REF_AREA` (decision 5). Call `imf_get_database` first to obtain the correct `key_format` and valid codes.
- Joined whole series keys can be folded when their distinct tuples form the full Cartesian product of the codes at each position. The count proves equivalence without enumerating the product. A sparse selection must be split across calls. A rejected country code gets its ISO counterpart alone when the dimension lists it, in either direction: `US` and `UK` → `USA` and `GBR` on `COUNTRY`, `USA` and `GBR` → `US` and `GB` on `REF_AREA`. Listed IMF counterparts take precedence over ISO and spelling suggestions (`G20` → `G120`, `EU` → `G998`, `XKX` → `KOS`, `PSE` → `WBG`). Suggestions never rewrite the selection.
- `start_period` / `end_period`: string — `YYYY` (annual), `YYYY-SN` (semi-annual), `YYYY-QN` (quarterly, e.g. `2023-Q1`), `YYYY-MM` or `YYYY-MNN` (monthly), `YYYY-Wnn` (ISO week), or a calendar-valid `YYYY-MM-DD` (daily), independent of the dataflow's own frequency. A bound is trimmed before the format check (`" 2023 "` → `2023`). Omit either to use the full available range. Malformed or calendar-invalid values and reversed ranges are rejected before the upstream call.
- `last_n_observations`: whole number from 1, with no maximum unless `IMF_CLAMP_LIMITS=false` (decision 25) — keeps each series' last N observations, after the period range when one is set; a series with fewer returns every one it has. "Latest" is per series: series end at different periods, and a WEO series ends in its projection years (`2031`). 0, negatives and fractions fail validation before any upstream call. The selection applies per series before placement. Forwarded upstream whenever no end bound is set and N is at most 2,147,483,646, the largest value the portal accepts (decision 22).
- `include_methodology_notes` defaults to false. It requests dataset notes, country notes where declared, and WEO series notes and details (decision 34).
- `missing_series_limit` (default 20, at most 5,000; a larger value returns 5,000 and echoes `missing_series_requested_limit` and `missing_series_applied_limit`) and `missing_series_offset` (default 0) select the page of `missing_series` (decision 28). They change neither the observations nor whether the result is staged.
- `agency_id`, `version`: as on `imf_get_database` — trimmed, matched case-insensitively, and a miss names the agency and version the `dataflow_id` exists under (decision 26).
- Every optional input sent as `""` or whitespace only is unset, exactly as if omitted (decision 26).
- `output_mode`: `auto | canvas` — `auto` preserves spill-only behavior. `canvas` stages the full result on a fresh or supplied `canvas_id`; supplying `canvas_id` alone never forces staging.

**Output (inline, no canvas spill):**
- `dataflow_id`, `key`, `start_period`, `end_period` — `dataflow_id` and `key` in their catalog and codelist spellings, as queried
- `last_n_observations`: number — echoed when set, and rendered in `content[]` as `**Last observations:** N per series`; absent otherwise
- `observations`: array of `{ series_key: string, time_period: string, value: number | null, text_value?: string, additional_measures?: Record<string, string>, status: string | null, reference_period?: string }`, ordered by the dates each period spans, earliest first, the shorter period first on the same first date (decision 9) — numeric `value` in base units, null for a missing or textual primary measure (decision 4); `reference_period` is the observation's own base period, present only when the observation carries one (decision 29)
- `series_attributes`: `{ unit: string | null, scale: string | null, decimals: number | null, reference_period?: string }` — the **first** series in the result; `scale` is the power of ten the series is published in, already reflected in `value` (decision 24); `reference_period` is the series' base period exactly as published, present only when the series carries one (decision 29)
- `series_metadata`: array of `{ series_key, unit, scale, decimals, reference_period? }` in order of first appearance in `observations`, present only when the query resolved to more than one series; `series_attributes` is its entry 0
- `code_labels` identifies each returned dimension/code pair and its published name. A missing name is null. A staged response includes labels for the preview and a `codes_table_name` for SQL joins over the complete selection.
- `publication_date` and `update_date` on every result: the release the observations come from, exactly as the IMF publishes it (`2026-09-30T13:00:00Z`), null where the dataflow publishes none (`NA_MAIN`, `SDG`) or where `notice` says the portal refused the request for them (decision 34). A dataflow and its vintage snapshots (`COFER`, `COFER_2025_OCT_VINTAGE`) carry their own. Both are staged columns too.
- `dataset_methodology_notes`: the English note the IMF attaches to the dataset as a whole, present only with `include_methodology_notes` and null when the dataset has none (`QNEA` and `ANEA` attach theirs per country). It is on the result only, never a staged column.
- `country_methodology_notes` maps each selected `COUNTRY` code to its English note or null when requested on a flow attaching notes to `COUNTRY` alone. It covers the full selection even on a staged preview and stays off the table.
- WEO and its vintages carry `latest_actual_annual_data`, `base_year` and `country_update_date`, plus `general_government_coverage` where published. `include_methodology_notes` adds `methodology_notes` and the available details listed in decision 34.
- For textual or additional measures and whitespace-sensitive cells, `content[]` renders the result as JSON. Otherwise it renders a single series' attributes on one `**Series:**` line and a multi-series result's as a table with one row per distinct combination of unit, scale, decimals, and — when any series carries one — reference period, listing every series key that has it (decision 13). An observation table adds a `Reference Period` column when any inline observation carries one
- `unresolved_attributes`: `{ concepts, series_count, guidance }`, present only when the attributes-only request that recovers a suppressed group fired and no response to it was read (decision 17): `concepts` names the unrecovered attributes (including requested WEO group attributes), `series_count` the series still null for one of them, and `guidance` says to retry or to query the probe's widened key, verbatim when one was built, which matches every code at the widened position
- `missing_series`: one page of `{ series_key, reason, available_range? }` in key order, 20 entries unless `missing_series_limit` says otherwise, and `missing_series_count`, the total — the requested series of a `+` key that returned no observation while others did, `reason` being `no_data`, `no_data_in_range` with the historical span, or `not_checked` when the page’s history lookup failed (decision 28). `missing_series_next_offset` names the next page while entries remain. All three are absent when every requested series returned, and the list is empty when `missing_series_offset` is past the last one
- `observation_count`: number — counted after any `last_n_observations` selection
- `staged`: boolean (true when the complete result is stored on DataCanvas)
- `truncated`: boolean (true only when inline `observations` is a strict preview of `observation_count`; independent of `staged`)

Without DataCanvas, or when automatic staging finds no free canvas, the result contains every selected observation and its series metadata with `staged: false` and `truncated: false`.

**Output (canvas spill):** a preview bounded by count, never by the response budget (decision 32):
- `canvas_id`: string — present whenever `staged`; pass to `imf_dataframe_describe` before `imf_dataframe_query`
- `table_name`: string
- `observation_count`: number
- `series_metadata` — the first 20 series in result order, or all of them; `series_attributes` stays entry 0
- `series_count`: number — present only when `series_metadata` is cut: the number of distinct series on the staged table
- `observations` — the first 100 in result order, ending before the first row of a series `series_metadata` does not list
- `retrieval_guidance` names both tables and explains how to read the staged series attributes and join the dimension codes to their labels.
- `content[]` renders the same entries and rows; a cut list's heading states `20 of <series_count>` and names `imf_dataframe_query` on `table_name`
- `unresolved_attributes`, `missing_series`, `missing_series_count`, `missing_series_next_offset` — as above; they sit in the shared result, so either placement carries them on both channels
- `staged: true`; `truncated` is true only when the inline preview omits observations

The staged table holds one row per returned observation (null padding dropped, decision 21; only each series' last N when `last_n_observations` is set, decision 22), and the inline `observations` are its first rows. Its columns are registered with an explicit schema rather than typed from the first 100 rows, since rows stage earliest period first and a leading run of whole numbers or of null values would otherwise type `value` as `BIGINT` (truncating every later fraction) or `VARCHAR`:

| Column | Type |
|:-------|:-----|
| `dataflow_id` | `VARCHAR` |
| `series_key` | `VARCHAR` |
| `time_period` | `VARCHAR` |
| `value` | `DOUBLE` |
| `status` | `VARCHAR` |
| `unit` | `VARCHAR` |
| `scale` | `VARCHAR` |
| `decimals` | `INTEGER` |
| `series_reference_period` | `VARCHAR` |
| `reference_period` | `VARCHAR` |
| `publication_date` | `VARCHAR` |
| `update_date` | `VARCHAR` |

The two reference-period columns are registered on every table, NULL where nothing is published: `series_reference_period` repeats the series' value on each of its rows, and `reference_period` carries the observation's own. The two date columns repeat the result's dates on every row, NULL where it has none. WEO tables add a `VARCHAR` column for each WEO field present on at least one selected series. `text_value` and `additional_measures` each add a `VARCHAR` column only when present somewhere in the selection. The latter holds a JSON object encoded as text.

**Error contract:**
```
errors: [
  { reason: 'dataflow_not_found', code: NotFound,
    when: 'dataflow_id matches no catalog dataflow, or none under the agency_id and version given',
    recovery: 'Call imf_list_databases to browse available dataflow IDs, or omit agency_id and version to auto-detect them.' },
  { reason: 'no_data', code: NotFound,
    when: 'Key is structurally valid but the dataflow holds no series for this code combination, or the dataflow publishes no series at all; the message makes no coverage claim when the availability lookup failed',
    recovery: 'Read the availability context in the error. An empty dataflow means no key will return data — call imf_list_databases and pick another dataflow. Otherwise, series_count 0 means the code itself has no coverage and dataflow_availability names codes that do, while series_count above 0 means the combination is wrong and available_codes names the codes that have data, stating how many of a dimension it shows when the list is capped.' },
  { reason: 'no_data_in_range', code: NotFound,
    when: 'The key returned observations but start_period/end_period excluded every one of them',
    recovery: 'The key is valid — widen start_period/end_period to overlap the period range reported in the error, or omit both to get the full series.' },
  { reason: 'key_dimension_mismatch', code: ValidationError,
    when: 'Number of dot-separated segments in key does not match the dataflow\'s DSD dimension count',
    recovery: 'Call imf_get_database to get the correct key_format for this dataflow, then reconstruct the key.' },
  { reason: 'empty_key_segment', code: ValidationError,
    when: 'A dot-separated position in key is empty or blank, or holds only empty + members (USA.NGDP_RPCH.+), which matches no series upstream',
    recovery: 'Put * at that position to match every code there, or a code from imf_get_database to pin it.' },
  { reason: 'wildcard_in_code_list', code: ValidationError,
    when: 'A key position combines * with other codes in a + list, where the portal ignores the * and returns only the listed codes',
    recovery: 'Use * alone at that position to match every code there, or list the wanted codes joined with +.' },
  { reason: 'invalid_key_code', code: ValidationError,
    when: 'A key code is not in its dimension\'s codelist, checked before any data request',
    recovery: 'Replace each named code with one from its dimension\'s codelist — a suggested code, or one found with imf_get_database using dimension_id and codelist_filter.' },
  { reason: 'key_too_long', code: InvalidParams,
    when: 'The IMF portal refused the data request because its URL is too long — a + list of a few hundred codes at one position',
    recovery: 'Put * at the position the message names to match every code there, or split its codes across several calls.' },
  { reason: 'invalid_period_format', code: ValidationError,
    when: 'start_period or end_period is not one of the recognized period formats',
    recovery: 'Use YYYY (annual), YYYY-SN (semi-annual), YYYY-QN (quarterly, e.g. 2023-Q1), YYYY-MM or YYYY-MNN (monthly), YYYY-Wnn (ISO week), or a calendar-valid YYYY-MM-DD (daily).' },
  { reason: 'invalid_period_range', code: ValidationError,
    when: 'start_period is later than end_period',
    recovery: 'Provide start_period less than or equal to end_period (chronological order).' },
  { reason: 'structure_unavailable', code: ServiceUnavailable, retryable: true,
    when: 'The dataflow structure cannot be fetched after catalog resolution',
    recovery: 'Retry the structure lookup after a short wait.' },
  { reason: 'canvas_unavailable', code: ConfigurationError,
    when: 'output_mode="canvas" was requested while DataCanvas is disabled',
    recovery: 'Enable CANVAS_PROVIDER_TYPE=duckdb or use output_mode="auto".' },
  { reason: 'canvas_not_found', code: NotFound,
    when: 'canvas_id names a canvas that has expired, was replaced while idle, was lost on a restart, or belongs to another session, and the result was to be staged on it',
    recovery: 'Omit canvas_id to stage the result on a fresh canvas. The tables staged on the expired canvas went with it, so stage again each one you still need.' },
  { reason: 'canvas_capacity_exhausted', code: RateLimited, retryable: true,
    when: 'output_mode="canvas" without canvas_id while DataCanvas is at its canvas cap; an auto-mode call there returns the result inline (decision 33)',
    recovery: 'Pass an existing canvas_id or use auto placement to receive the full result inline.' },
  { reason: 'dataflow_list_unavailable', code: ServiceUnavailable, retryable: true,
    when: 'The dataflow catalog that dataflow_id is resolved against could not be fetched',
    recovery: 'Retry in a few moments; the catalog is cached for an hour once it succeeds.' },
  { reason: 'data_unavailable', code: ServiceUnavailable, retryable: true,
    when: 'The data request failed after its retries — 5xx, a body that is not JSON or carries no SDMX data, unreachable, or timed out — or the call spent its 45-second budget',
    recovery: 'Retry shortly; the IMF portal is intermittently slow or unavailable. A wide key (* or a long + list) on a large dataflow can also be narrowed to fewer series so the portal answers sooner.' },
  { reason: 'rate_limited', code: RateLimited, retryable: true,
    when: 'The IMF portal answered the data request with HTTP 429 after its retries',
    recovery: 'Wait the retryAfter seconds the error carries, or a few seconds when it carries none, then retry the same call.' },
]
```

---

#### `imf_get_lending_arrangements`

Omit `country` for active commitments across members. A three-letter member code selects the member’s history, including expired arrangements. The Finance selector has its own keys (`KOS` and `XKX` both select Kosovo). Use the SDMX flow `FA` for outstanding credit time series.

The service requests the last month-end on or before `as_of` (ISO date, capped at today in UTC, today by default). Mid-month requests can produce false empty histories. The result reports the printed month-end, which may be earlier, and discloses any change to an explicit date. It includes `mode` (`active` or `history`), requested `country` when supplied, `as_of`, `arrangements`, `count`, `source` and `source_url`.

Rows carry `member`, `facility`, `arrangement_date`, `expiration_date` and `amount_agreed_sdr`. The parser converts thousands of SDRs to whole SDRs. Missing amounts invalidate the report. Totals are excluded and “of which” rows nest in `supplements`, outside the count.

| Report | Balance fields |
|:--|:--|
| Active | `undrawn_balance_sdr` and `member_credit_outstanding_sdr`. The latter repeats for a member and `account`, so summing it across commitments double-counts credit. Supplements carry their own `amount_outstanding_sdr`. |
| History | `amount_drawn_sdr` and `amount_outstanding_sdr` per entry, including supplements. |

Only a matching dated member page explicitly reporting no records yields an empty history. Unknown codes fail as `unknown_member` (ValidationError), mismatched or malformed reports as `invalid_lending_report` (SerializationError), and rejected requests or redirects as `report_rejected` (ServiceUnavailable). Retry `report_unavailable` (ServiceUnavailable) and `rate_limited` (RateLimited), respecting `retryAfter` when present.

---

#### `imf_dataframe_describe`, `imf_dataframe_query`, and `imf_dataframe_drop`

All three are registered only when DataCanvas is configured (`CANVAS_PROVIDER_TYPE=duckdb`). Without it, `disabledTool()` keeps them out of `tools/list` and in the HTML landing-page inventory with `CANVAS_PROVIDER_TYPE=duckdb` as the enable hint (decision 23).

**Error contract (all three tools):**
```
errors: [
  { reason: 'canvas_not_found', code: NotFound,
    when: 'canvas_id does not match any registered DataCanvas session (expired, wrong session, or canvas disabled)',
    recovery: 'Re-run imf_query_dataset to obtain a fresh canvas_id.' },  // imf_dataframe_describe, imf_dataframe_query
]
```

On `imf_dataframe_drop` the same reason carries its own recovery, since an expired canvas took its tables with it and re-staging data only to drop it costs an upstream fetch for nothing: `'The canvas has expired or was never staged, and its tables went with it, so nothing is left to drop.'`

**Additional error contract on `imf_dataframe_query`:**
```
errors: [
  { reason: 'missing_table', code: NotFound,
    when: 'The canvas exists but sql references a table that is not staged on it',
    recovery: 'Call imf_dataframe_describe to list staged tables, or re-run imf_query_dataset to stage the source data again.' },
  { reason: 'invalid_sql', code: ValidationError,
    when: 'sql is not a single SELECT statement, or is SELECT-shaped but fails to prepare, or returns rows with colliding column names',
    recovery: 'Send exactly one SELECT (or WITH … SELECT) statement and check names against imf_dataframe_describe.' },
  { reason: 'sql_not_permitted', code: ValidationError,
    when: 'sql parses as SELECT but the read-only gate refuses it — external-data/PRAGMA table function, a system catalog read or named (an alias or CTE spelled like a DuckDB metadata view counts), a non-allowlisted plan operator, or a file named instead of a staged table',
    recovery: 'Query only the tables listed by imf_dataframe_describe using plain SELECT features. An alias spelled like a DuckDB metadata view is refused the same way: rename it.' },
  { reason: 'query_out_of_memory', code: DatabaseError,
    when: 'DuckDB runs out of memory preparing or executing the query',
    recovery: 'Filter before joining or sorting and select fewer columns. Staged tables remain available.' },
  { reason: 'sql_execution_error', code: ValidationError,
    when: 'sql prepares but fails while it runs, such as a failed cast or an arithmetic overflow',
    recovery: 'Use TRY_CAST for a conversion that can fail, cast to a wider type such as HUGEINT or DOUBLE before arithmetic that can overflow, or filter out the rows the message names.' },
]
```

The handler maps known provider errors to these reasons and propagates unlisted failures. File reads (`sql_read_only`) map to `sql_not_permitted`. A specific binder hint can identify a required cast. When output names collide, assign distinct `AS` aliases so each value has its own row key.

**Additional error contract on `imf_dataframe_drop`:**
```
errors: [
  { reason: 'invalid_table_name', code: ValidationError,
    when: 'table_name is empty, malformed, longer than 63 characters, or a reserved SQL keyword',
    recovery: 'Copy an exact table name from imf_dataframe_describe and try again.' },
]
```

The tool calls the atomic `CanvasInstance.drop(table_name)` primitive directly. A missing table or repeated drop is a successful `dropped: false` result; only the core identifier reasons map to `invalid_table_name`, and unrelated framework errors pass through unchanged. With DataCanvas configured, `disabledTool()` keeps the definition in the HTML landing-page inventory with `IMF_ENABLE_DATAFRAME_DROP=true` as its enable hint while omitting it from `tools/list` when the flag is false; without DataCanvas, the hint names both settings still missing. The SEP-1649 discovery document at `/.well-known/mcp.json` intentionally carries capabilities and connection metadata without tool definitions.

**Additional constraints on `imf_dataframe_query`:**
- `sql`: one statement, starting with `SELECT` or `WITH`. The handler's `/^\s*(?:SELECT|WITH)\b/i` shape check runs *before* canvas acquisition, so a malformed statement fails as `invalid_sql` before any canvas lookup. It is narrower than the framework gate, which classifies a statement from DuckDB's parse of it and also admits FROM-first, `VALUES`, `SHOW`, `DESCRIBE`, and parenthesized reads. Statement typing is authoritative in the framework, which parses with DuckDB — `WITH … SELECT` types as `SELECT`, `WITH … INSERT` types as `INSERT` and is rejected.
- `row_count` is the number of returned rows. `truncated` is true when DataCanvas omitted rows at its configured row limit (default 10,000). Use a deterministic `ORDER BY` with `LIMIT` and `OFFSET` to page larger results. Both output surfaces preserve complete cell values and column names.

### Resources

| URI Template | Description | Pagination |
|:-------------|:------------|:-----------|
| `imf://database/{dataflow_id}` | Bounded discovery metadata for one dataflow — dimensions, up to 50 codes each, counts, name, description, and continuation metadata. | None (single record) |

**Resource error behavior:** declares and emits `dataflow_not_found`, `structure_unavailable`, and `dataflow_list_unavailable`, each with sanitized recovery guidance. Shares `imf_get_database`'s bounded projection and returns a continuation object naming `imf_get_database`, `dimension_id`, `limit`, and `offset`; the existing URI remains discovery-only rather than encoding paging controls.

### Prompts

None — this is a pure data server; no reusable message templates warranted.

---

## Overview

Global macroeconomic and financial statistics from the International Monetary Fund, accessed via the IMF's SDMX 3.0 portal (`api.imf.org`). Covers 100+ dataflows including WEO projections, balance of payments, exchange rates, price indices, international liquidity, government finance, and national accounts for ~190 member countries. IMF Financial Data supplies lending reports independently of SDMX discovery.

The server follows the **discover → describe → query** workflow: `imf_list_databases` to find a dataflow id, `imf_get_database` to resolve dimension codes, `imf_query_dataset` to fetch observations. With DataCanvas enabled, large analytical pulls spill automatically and smaller pulls can be staged explicitly; without it, or at its canvas cap on an `auto` call without `canvas_id`, the entire selection returns inline. A staged handle is consumed through `imf_dataframe_describe` before `imf_dataframe_query`, then its table can be reclaimed through opt-in `imf_dataframe_drop`.

**Audience:** Economists, macro/sovereign-risk analysts, development researchers, financial journalists, and agents answering questions like "what's country X's current-account balance?", "how do WEO projections compare across emerging markets?", or "what are US inflation trends since 2010?"

---

## Requirements

- Keyless access to `api.imf.org` for SDMX and `www.imf.org` for Financial Data reports
- SDMX 3.0 JSON format (`application/vnd.sdmx.data+json;version=2.0` or default `application/json`)
- Discovery: `GET /external/sdmx/3.0/structure/dataflow` → all dataflows with id, agencyID, version, name, and the DSD `structure` URN
- Structure: `GET /external/sdmx/3.0/structure/datastructure/{agency}/{dsd_id}/{version}?references=all` → dimensions + all codelists
- Data: `GET /external/sdmx/3.0/data/dataflow/{agency}/{flow}/{version}/{key}` with optional `attributes`, `c[TIME_PERIOD]` and `lastNObservations` (decisions 9, 22 and 34)
- Key format: dot-separated dimension codes in DSD order (e.g. `USA.NGDP_RPCH.A` for WEO; `USA.CPI._T.IX.M` for CPI)
- Dimension codes are positional — order is defined per-DSD, not globally uniform across dataflows
- Economy codes are ISO 3-letter (USA, GBR, DEU, …) in `COUNTRY`, `COUNTERPART_COUNTRY` and `JURISDICTION` dimensions, ISO 2-letter in `REF_AREA` and `COUNTERPART_AREA` (decision 5)
- Observations returned in compact SDMX-JSON format: indexed by position (e.g. `"0":["-0.257"]`) requiring resolution against `structures[0].dimensions.observation[0].values` for time labels
- Attribute data carried per-series (SCALE, DECIMALS_DISPLAYED, UNIT, IFS_FLAG), per-observation (STATUS or OBS_STATUS, PRECISION), and per-dataset (PUBLICATION_DATE, UPDATE_DATE, METHODOLOGY_NOTES, only when the request names them: decision 34) — the series-level ids are not uniform across the catalog (see decision 15)
- DataCanvas (DuckDB) for large analytical result sets — on by default, off with `CANVAS_PROVIDER_TYPE=none`; table-level cleanup is opt-in via `IMF_ENABLE_DATAFRAME_DROP=true`

---

## Services

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `ImfSdmxService` | `api.imf.org` SDMX 3.0 REST API and 2.1 availability constraints | `imf_list_databases`, `imf_get_database`, `imf_query_dataset`, `imf://database/{dataflow_id}` |
| `getLendingReport` | IMF Financial Data month-end reports | `imf_get_lending_arrangements` |
| Canvas accessor | `DataCanvas` from mcp-ts-core | `imf_query_dataset`, `imf_dataframe_describe`, `imf_dataframe_query`, `imf_dataframe_drop` |

---

## Config

| Env Var | Required | Description |
|:--------|:---------|:------------|
| `CANVAS_PROVIDER_TYPE` | No (default: `duckdb`) | DataCanvas for large query result spill; registers the dataframe tools. `src/config/canvas-default.ts` sets the default before any tool module loads. Requires the `@duckdb/node-api` dependency. Set to `none` to return the entire selection inline (decision 23). |
| `IMF_ENABLE_DATAFRAME_DROP` | No (default: `false`) | Set to `true` to register the destructive `imf_dataframe_drop` table-cleanup tool. |
| `IMF_CLAMP_LIMITS` | No (default: `true`) | A count input above its cap is reduced to the cap and the result says so. `false` rejects it and advertises the cap as the schema `maximum` (decision 25). |
| `IMF_BASE_URL` | No (default: `https://api.imf.org/external/sdmx/3.0`) | Override SDMX only. The availability URL replaces the trailing `/sdmx/3.0` with `/sdmx/2.1`. |
| `IMF_REQUEST_TIMEOUT_MS` | No (default: `30000`) | Per-request timeout in milliseconds. IMF SDMX 3.0 responses can be slow on large dataflows. A request never runs past what is left of its call's 45-second budget (decision 30). |

---

## Implementation Order

1. **Config and server setup** — `src/config/server-config.ts` with `IMF_BASE_URL`, `IMF_REQUEST_TIMEOUT_MS`; canvas accessor wired in `setup()`
2. **ImfSdmxService** — `fetchDataflows()`, `fetchDataStructure()`, `fetchData()` with retry, timeout, SDMX-JSON parse; dimension key builder; observation decoder (position index → time label)
3. **`imf_list_databases`** — catalog and indicator filters, paged with `limit`/`offset` and shortened descriptions (the full catalog does not fit a single response worth spending)
4. **`imf_get_database`** — DSD fetch with `?references=all`; dimensions + codelists; local name→code resolution; optional definitions, hierarchy and scoped availability
5. **`imf_query_dataset`** — key validation, data fetch, observation decode, spillover for large results
6. **`imf_dataframe_describe` + `imf_dataframe_query` + `imf_dataframe_drop`** — canvas inspection, bounded SQL, and opt-in table cleanup (registered only when DataCanvas is configured)
7. **`imf://database/{dataflow_id}` resource** — DSD fetch + bounded codelist discovery, stable URI
8. **`imf_get_lending_arrangements`** — member selection, month-end lookup and report parsing

Each step is independently testable.

---

## Domain Mapping

| Noun | Operations | Notes |
|:-----|:-----------|:------|
| Dataflow | list (full catalog), get (structure + codelists) | Discovery surface |
| Dimension | list per dataflow, resolve code by name | Part of `imf_get_database` |
| Codelist | fetch per DSD dimension | Returned inline in `imf_get_database` |
| Observation | fetch by dimension key + time range | `imf_query_dataset` |
| Canvas table | register (spill), describe, query, drop | `imf_query_dataset` + dataframe trio |
| Lending arrangement | active commitments or member history | `imf_get_lending_arrangements` |

---

## Workflow Analysis

**`imf_query_dataset` upstream call sequence:**

| # | Call | Purpose |
|:--|:-----|:--------|
| 1 | `GET /structure/dataflow` (cached) | Resolve dataflow_id case-insensitively to its catalog spelling; get agencyID + version if not provided |
| 2 | `GET /structure/datastructure/{agency}/{dsd}/{version}?references=all` (cached) | Resolve dimension order and code spellings. Fall back to the versioned dataflow with references if needed. |
| 3 | `GET /data/dataflow/{agency}/{flow}/{version}/{key}` | Request attributes (decision 34), a widened time window for supplied bounds (decision 9) and eligible `lastNObservations` (decision 22). |
| 3a | Retry without the explicit attribute list | On HTTP 400 for the list, disclose missing metadata. URL length refusals still fail. |
| 3b | `GET /data/dataflow/…/{widenedKey}?attributes=series&measures=none` | Recover suppressed group attributes when possible (decision 17). |
| 3c | Repeat without N, retaining any time filter | Padding may have displaced observations (decision 22). |
| 4 | Decode and apply local overlap | If a bounded selection is empty, check full history (decision 10). For partial results check the missing page (decision 28). |
| 5 | Result placement | Return all selected rows inline, or stage observations and label lookup tables, with a preview of 20 series and up to 100 observations (decision 32). |

Catalog and structure reads use cached metadata. Observation requests are live. Conditional reads and retries share the call deadline (decision 30).

---

## Design Decisions

### 1. Access model: `api.imf.org` SDMX 3.0, keyless

**Confirmed via live probing (2026-06-05):**

| Endpoint | Status | Notes |
|:---------|:-------|:------|
| `http://dataservices.imf.org/REST/SDMX_JSON.svc/` | **DEAD** — DNS does not resolve | The legacy endpoint cited in most IMF API client documentation is gone |
| `https://sdmxcentral.imf.org/ws/public/sdmxapi/rest/` | **Partially working** — structure endpoints return XML, but data endpoints return "No Results Found" | Structures-only, not a data source |
| `https://api.imf.org/external/sdmx/3.0/` | **Working, keyless** — all tested endpoints return 200 without auth | The current canonical endpoint |

The `api.imf.org` portal does not require registration for data queries. All dataflows, datastructures with codelists, and observations are accessible without credentials.

**SDMX surface on `api.imf.org`:** The new portal does not carry the legacy `IFS` (International Financial Statistics) monolithic database. IFS has been decomposed into topic-specific dataflows: `CPI` (Consumer Price Index), `ER` (Exchange Rates), `IL` (International Liquidity / reserves), `MFS_*` (Monetary and Financial Statistics components), `IIP` (International Investment Position). This is a richer structure — each sub-database has its own DSD with tailored dimensions — but agents need `imf_list_databases` + `imf_get_database` to navigate it, since the legacy "IFS → indicator code" mental model no longer applies.

**IFS legacy name in server description and tool descriptions:** the `IFS` legacy acronym should not appear as a database code; refer to its constituent databases by name.

### 2. DataCanvas: adopted

IMF macro data is inherently analytical — multi-country GDP comparisons, BOP time series, WEO cross-country projections. An agent querying 30 countries × 5 indicators × 20 years = 3,000 observations is exactly the "agent would run `GROUP BY country`" shape that earns a canvas. DataCanvas is adopted. Automatic placement measures the actual MCP success result (`structuredContent` plus rendered `content[]`, including enrichment trailers) and stages only when that result exceeds 100,000 serialized characters. The measurement leaves out the `missing_series` page, its count and next offset, and the past-the-end notice: staging cannot shrink them, so counting them would stage a small result for a long page, and `missing_series_limit` never changes where a query's observations land. A staged result is not measured again: it carries the handle, attribution, guidance, the truthful `observation_count`, and a preview bounded by count — the first 20 series' attributes and at most 100 observations — while the table holds every series and row (decision 32). The canvas is on by default and can be turned off with `CANVAS_PROVIDER_TYPE=none`. Without it, the selected result returns inline in full (decision 23).

The `canvas_id` from `imf_query_dataset` is reachable via `imf_dataframe_query` and `imf_dataframe_describe`; opt-in `imf_dataframe_drop` reclaims one completed table without deleting unrelated tables or invalidating the canvas.

### 3. Key format: dimension-positional, DSD-local

SDMX dimension keys are ordered by the DSD's `keyPosition` values, which differ per dataflow. WEO uses `COUNTRY.INDICATOR.FREQUENCY`; BOP uses `COUNTRY.BOP_ACCOUNTING_ENTRY.INDICATOR.UNIT.FREQUENCY`; CPI uses `COUNTRY.INDEX_TYPE.COICOP_1999.TYPE_OF_TRANSFORMATION.FREQUENCY`. The key format is not documented on-screen — it's latent in the DSD.

**Consequence for UX:** `imf_get_database` must return the dimension order explicitly (e.g. `"key_format": "COUNTRY.INDICATOR.FREQUENCY"`) so agents can construct keys without re-fetching the DSD. The tool description should state that `imf_get_database` is mandatory before querying.

### 4. Observation decoding: positional index → time label

The compact observation key indexes the observation dimension’s `values` in the structure referenced by the dataset. The cell array begins with all declared measures (one by default), then observation attributes. Reading status or reference period at a fixed offset would mistake a second measure for an attribute.

A finite decimal or scientific literal in the first slot yields `value`. Other nonempty primary cells retain their text in `text_value` with `value: null`. `additional_measures` maps the remaining populated measure IDs to strings, including numeric literals. Any populated measure keeps the row through padding removal.

### 5. Economy codes: the dimension's codelist decides, ISO 3-letter nearly everywhere

The dimension name tells the two forms apart. Of 237 dataflows, 233 have a `COUNTRY` dimension and two ISORA ones name it `JURISDICTION`; these, and `COUNTERPART_COUNTRY`, take ISO 3-letter codes: `USA` not `US`, `GBR` not `GB`, `DEU` not `DE`, with `KOS` and `WBG` as the IMF's own. `NA_MAIN` (`REF_AREA`, `COUNTERPART_AREA`) and `SDG` (`REF_AREA`) take 2-letter codes instead: `AE`, not `ARE`. The instructions and tool descriptions state both, the 3-letter rule first, because models default to 2-letter. A code in the wrong form is still rejected, with its IMF or ISO counterpart as the one suggestion when the dimension lists it.

### 6. Vintage dataflows excluded from primary surface

The portal exposes 70+ `_VINTAGE` dataflows (e.g. `WEO_2025_OCT_VINTAGE`, `CPI_2026_APR_VINTAGE`). These are point-in-time snapshots used for reproducibility. `imf_list_databases` filters them out by default (opt-in via `include_vintages: true` flag) to keep the discovery surface clean.

### 7. `format()` completeness requirement

`imf_query_dataset` has two output paths (inline observations vs. canvas spill) — both must be content-complete in `format()`:

- **Inline path:** render the bounds, attributes, code labels and all selected observations. The two placement flags are `staged: false` and `truncated: false`.
- **Canvas path:** render the canvas handle summary — `canvas_id`, `table_name`, `observation_count`, `staged`, and `truncated` — plus instructions for follow-up (`imf_dataframe_describe` → `imf_dataframe_query`). The same instructions are carried in `structuredContent.retrieval_guidance`; when an unparsed-period `notice` also applies, both fields and both content blocks are returned together.

`imf_get_database` format: render `key_format` prominently (first line), then each dimension with its codelist or availability entries and page counts. Every preview is bounded at 50; a selected `dimension_id` can use `limit`/`offset`, and `next_offset` names the continuation call. Availability mode also renders series/time coverage and per-dimension available counts. A dimension with no entries distinguishes filter miss, offset past the end, unresolved codelist, and no published coverage.

### 8. Caching strategy

- Dataflow list: cache 1 hour — changes only when IMF publishes new releases. A response without dataflows is never cached
- A structure without dimensions is never cached
- DSD + codelists: cache 24 hours per `(agency, dsd_id, version)` — rarely changes within a version
- Full availability: cache one hour per agency, flow and version in `ctx.state`. Coverage of a caller's key goes in a separate 16 MiB `BoundedCache` keyed by request URL, since any number of keys is possible. An all-wildcard key shares the dataflow-wide entry.
- Indicator index: cache for one hour the dimension map, once it covers every structure in the catalog, and each codelist as it arrives. A search the call budget cuts short leaves the next one less to read. Recheck catalog coverage before reusing the map. One request lists codelists of one version, since listed IDs and versions form a cross product.
- Data observations: no cache — always live
- Lending reports: a separate 16 MiB process cache holds successfully parsed public reports by dated URL for 24 hours. A miss makes one request with the configured timeout capped at 45 seconds.
- MCP metadata responses: public one-hour cache hints on all six cacheable 2026-07-28 operations (`tools/list`, `prompts/list`, `resources/list`, `resources/templates/list`, `resources/read`, `server/discover`); 2025 responses are unchanged

SDMX metadata uses tenant-scoped `ctx.state` with a TTL.

### 9. Periods are date spans: bounds compare by overlap, rows sort by span

A period label names an interval, not an instant: `2023` is January–December, `2023-Q1` is January–March. Both bounds resolve to the span of dates they name, and an observation is kept when its own span overlaps `[start.lo, end.hi]`.

Comparing normalized label *strings* instead — the earlier approach — made the two bounds behave differently at the same granularity gap: `start_period: "2023"` admitted `2023-M01` because `"2023" <= "2023-01"`, while `end_period: "2023"` rejected it because `"2023-01" > "2023"`, dropping every month of the final year.

Overlap rather than containment for the reverse case (a bound finer than the data, e.g. quarterly bounds against annual observations): containment would silently drop the observation straddling the bound, which is the same class of quiet data loss the change exists to remove. Overlap also makes `start_period` and `end_period` symmetric, and a range that genuinely selects nothing is now diagnosed rather than misreported (decision 10).

The same spans back input validation: a range is reversed only when `start.lo > end.hi`, so a mixed-granularity forward range (`start_period: "2023-Q2"`, `end_period: "2023"`) is accepted rather than read as reversed.

Annual, semiannual, quarterly, monthly, ISO weekly and daily labels share a `YYYYMMDD` sort key. Month and coarser spans use day 31 for the closing edge because no real date in that month sorts above it. An ISO week runs Monday through Sunday and belongs to the year of its Thursday. `2026-W01` spans 2025-12-29 through 2026-01-04, overlapping both annual observations.

The portal applies containment to `c[TIME_PERIOD]`. To preserve overlaps, send `ge:` December 26 of the year before the start span and `le:` January 6 of the year after the end span. This includes the entire calendar years touched and six extra days for crossing weeks. Omit absent or unrepresentable edges. Local overlap determines the final selection.

An unparsed label is kept rather than filtered, because dropping data over an unrecognized label shape is worse than ignoring the bound for it. Left silent, though, that fallback reproduces exactly the loss the string comparison caused — the response echoes a range it did not apply. So the success path carries a `notice` naming how many observations were returned unfiltered and a sample of their labels, and a shape the portal adds later surfaces instead of quietly widening a range.

The same spans order the result. Observations sort by the first day each period names, and on a shared first day by the last, so one year runs `1996-01-01, 1996-M01, 1996-Q1, 1996-S1, 1996, 1996-01-15, 1996-M02 …`. Sorting by label string put every month of a year before its quarters: on `CPI` `USA+GBR+DEU+FRA+JPN.CPI._T.YOY_PCH_PA_PT.*` without a canvas, the prefix ended at `1996-M08` with `1996-Q1` and `1996-Q2` behind the cut, and `start_period: "1996-M08"`, as the guidance says to resume, excludes both. In span order every row after a cut starts on or after the first day of the last row before it, so the overlap rule keeps it on resume. Within one label shape span order is label order, so a single-frequency result keeps its order. Labels naming the same days compare as strings, an unparsed label sorts after every parsed one, and rows sharing a label keep their decoded order. The order also decides which series lead `series_metadata` and the staged preview, and so which one `series_attributes` describes. One parser, `src/services/imf-sdmx/time-period.ts`, serves the service's sort and the tool's range filter, and the sort parses each distinct label once.

### 10. `no_data` distinguishes coverage from range

When a bounded response has no observations left after padding removal and overlap filtering, the handler repeats the key without a time window or N. A failed read propagates. A successful read goes through the same local filters, so an empty portal window alone can never establish that a series has no history.

History entirely outside the requested bounds yields `no_data_in_range` with the requested range, full observed range and excluded count. Only a key with no non-padding history takes the `no_data` coverage path. Both errors render wildcard keys as copyable literals. Coverage codes and dates appear once in the message. When the first position has data, the recovery hint suggests a key retaining that position and wildcarding the others for `imf_get_database`.

### 11. Query recovery availability discloses its own listing cap

The `no_data` enrichment is a bounded diagnostic on the query failure path. Its separate `AvailabilityResult` parser keeps a 20-code cap so an error stays compact, but an unannotated slice presents itself as the complete set, so a caller that does not find its own valid code in the list concludes the code is uncovered. The opt-in `imf_get_database` discovery path with `available_only=true` or `key` uses a separate uncapped parser and cache, then bounds the full coverage through ordinary preview or selected-dimension paging; it does not widen or alter this recovery payload.

`AvailabilityDimension` therefore carries the pre-cap `count` alongside the `codes` slice, and the message states both: `INDICATOR: 20 of 46 codes with data shown (…)`. A dimension inside the cap prints its codes plain, and reads as complete because it is.

Annotating rather than suppressing the sample keeps the failure immediately useful without forcing another call. `imf_get_database available_only=true` is the continuation when the complete coverage set matters: for example, `PIP`'s `ACCOUNTING_ENTRY` codelist runs past the 50-entry preview while exactly two of its codes have data. Mid-size dimensions are the common case and the one where a sample earns its tokens: 20 of `PIP`'s 46 covered indicators is enough to spot a mistyped code, where 20 of 210 countries is not — but the annotation costs nothing in either case, and neither misleads.

### 12. Series attributes belong to a series, not to a query

`+` and `*` keys are the tool's main analytical shape, and the series they resolve to do not share attributes: in `USA.NGDPD+NGDP_RPCH.A`, `NGDPD` carries `SCALE` `9` while `NGDP_RPCH` carries `0`. One flat `series_attributes` record therefore describes at most one of them. Attributes are decoded per series and keyed by decoded series key, and everything downstream — the inline payload, the canvas rows, the rendered table — reads them through that key, so a row can only receive its own series' unit and scale.

The output stays additive rather than redefining the existing field: `series_attributes` keeps working for the single-series case that dominates, and a query resolving to more than one series carries `series_metadata` alongside it, one entry per distinct `series_key`. A caller that never issues a multi-series key sees an unchanged response, and one that does gets a list keyed to the same `series_key` its observations carry. `series_attributes` describes the first series in that case, and its `.describe()` says so — an unlabeled "one of them" is what made the field misleading in the first place.

The precision attribute — `DECIMALS_DISPLAYED` on an IMF-authored structure, and see decision 15 for the rest — is decoded the same way as the other coded attributes. The series entry holds an index into the attribute definition's `values`, not the digit count: WEO's `[0, 0, 0, …]` against `values: [{ id: "3" }]` reads as 0 decimals for a series that displays 3. Reading it straight was reporting the index.

### 13. The formatted channel carries what the structured one does

Clients differ in which surface they forward, so an attribute present only in `structuredContent` is invisible to half of them. The `Series:` line used to be gated on a *meaningful* scale, which meant a series with the `0` sentinel and no unit rendered nothing at all — dropping `decimals` with it, and leaving a `content[]`-only client with no precision or scale information for the most common WEO shape.

The sentinel and the suppression are separable concerns. A bare `0` beside a value is genuinely misleading — it reads as an observation of zero — but the fix for that is to name it, not to drop the line: scale `0` renders as `published in units` (decision 24), and every other attribute renders beside it. `structuredContent` still carries the raw upstream code, so nothing is normalized away before the structured channel. A multi-series result renders the same facts as a table instead of a single line: one row per distinct combination of unit, scale, decimals, and reference period, in order of first appearance, listing every series key that has it, with a null fact rendered `—`.

The line is omitted only when the series has no attributes at all, which is the one case where there is nothing to say.

Render every delivered series’ attributes. On a staged result the same count-bounded preview feeds both response surfaces, and the full series inventory is available through SQL.

### 14. An empty dataflow is a different failure from an uncovered code

The `no_data` availability enrichment (decision 10) blamed the caller's first dimension code whenever `series_count` was 0. For a dataflow that publishes nothing — several recent `_VINTAGE` flows, reachable through `include_vintages: true` — every code produces that message, so the recovery ("try a different code") is a loop with no exit.

The discriminator is not visible in the key-scoped constraint. `availableconstraint/EER/TUR..` (an uncovered country in a dataflow holding 732 series) and `availableconstraint/CPI_2026_MAY_VINTAGE/USA..` (an empty dataflow) return the same document apart from the ids: `series_count: 0` and a `<str:CubeRegion include="true"/>` with no `KeyValue` children. An empty cube region therefore distinguishes nothing.

The dataflow-wide constraint does. `availableconstraint/{flow}/` reports the flow's own series count — 732 for `EER`, 0 for `CPI_2026_MAY_VINTAGE` — and, when non-zero, a cube region naming codes that do have data. So a `series_count: 0` result triggers one further request, only on a path that already has no data to return:

| Key-scoped `series_count` | Dataflow-wide `series_count` | Diagnosis |
|--:|--:|:--|
| 0 | 0 | The dataflow is empty — recovery points at `imf_list_databases`, never at another code |
| 0 | > 0 | The code is uncovered — recovery keeps its wording and now names codes that do have data |
| > 0 | not requested | The combination is wrong (decision 10, unchanged) |

A failed second probe degrades to the previous per-code message rather than masking the diagnosis, matching how the first probe already degrades. A first probe that fails, or answers with a body that carries no `series_count` annotation, establishes no coverage at all, so `no_data` then says coverage could not be checked and points at retrying or at `imf_get_database` with `available_only=true`, rather than blaming a code.

### 15. An attribute is located by concept, not by one id

Series attributes were located by exact id — `UNIT`, `SCALE`, `DECIMALS_DISPLAYED` — which is the convention on IMF-authored structures and only those. Structures the IMF publishes but did not author name the same facts differently, so `NA_MAIN` reported `unit`, `scale`, and `decimals` as `null` for every series while its payload carried `DECIMALS` `2` and `UNIT_MULT` `0`, and the formatted channel dropped the `Series:` line entirely for having nothing to print.

Naming the observed exceptions would have left the same defect on whatever was not sampled, so the alias sets come from the catalog rather than from the report: every dataflow's DSD attribute list, read for the ids whose `attributeRelationship.dimensions` spans the *entire* series key. A `dimensions` relationship over a proper subset of it is a different attachment level — `dimensionGroup` in the live payload, not `series` — and reading it the same way would misidentify a defect an index into the series array cannot reach (decision 16). The declared set is a superset of what any data response carries, so it bounds the problem — 222 dataflows over 214 distinct structures yield seven full-series-key spellings, tabulated under *Decoding series attributes* above, and three dataflows outside the IMF convention: `NA_MAIN`, `SDG`, `PCPS`.

`PRECISION` and `SDG`’s `UNIT_MULT` attach to observations. The decoder reads observation-level unit and scale at their own offsets only when the series and group leave that concept unset. Populated cells in the returned series must agree. A conflict or no usable value leaves the concept null. `PRECISION` does not supply series decimals.

Two dataflows change what a caller sees. `NA_MAIN` reports scale `0` and 2 decimals where it reported nulls — and so renders a `Series:` line reading `published in units | 2 decimals`, its first. `SDG` reports units such as `PER_100000_POP`. `PCPS`'s `DECIMAL_DISPLAYED` is now located but carries no value upstream, so its output is unchanged until the IMF populates it.

The alias list order is precedence, IMF spelling first. It is unreachable today — no dataflow declares two spellings of one concept — and exists so one that later does resolves identically on every request instead of by whichever id its payload lists first.

### 16. An attribute is located by attachment level as well as by id

Decision 15 found every id the portal spells `unit`, `scale`, and precision with, and still left `unit` null on most of the catalog — because the ids were only ever looked for in one of the two places the portal puts them. SDMX 3.0 buckets an attribute by how much of the series key its DSD relationship names: the whole key is `series` and lives on each series' own row, a proper subset is `dimensionGroup` and lives once per group in `dataSets[0].dimensionGroupAttributes`. Of 222 dataflows, `UNIT` or `UNIT_MEASURE` is declared against a subset on 164 and against the whole key on 2 — so the bucket the decoder read was the rare one. `scale` and precision run the other way and needed no change: never `dimensionGroup`, series-attached on 218 and 215 flows.

A group key carries one colon-separated slot per declared dimension, in the same order the series key indexes and with the observation dimension last, so `WEO`'s three-dimension key produces four slots. The slots the group constrains hold an index into that dimension's `values`; the rest are empty and match anything. `":0::"` therefore reads as "INDICATOR is its first code, any country, any frequency, any period" — which is exactly what `UNIT` is declared against on `WEO`, `dimensions: ["INDICATOR"]`.

Which slots a key constrains says which *relationship* the row was filed under; it does not say which *attribute* any one cell of that row describes. Half the catalog needs that distinction: 114 dataflows file group attributes over more than one subset — `FSIBSIS` puts `UNIT` under INDICATOR and `ACCOUNTS` under SECTOR + INDICATOR, `FAS` spreads ten attributes over COUNTRY, INDICATOR, and TYPE_OF_TRANSFORMATION — so a series falls in one row per subset and several rows describe it at once. Each concept is therefore taken from the bucket its own `relationship.dimensions` selects. Reading whichever row matched instead holds only while every row leaves the cells of other relationships null, which is a property of today's payloads rather than anything the format guarantees, and its failure is a plausible unit belonging to a different set of series rather than a visible gap. The relationship is ordered against the key before it names slots, since it lists its dimensions in no particular order: `QGDP_WCA` declares one against `["TYPE_OF_TRANSFORMATION", "INDICATOR"]`, the reverse of the key order.

Group keys are indexed once by the slots they constrain, so a concept costs one keyed lookup per series however many groups or subsets the structure has. On a 40,000-series decode the dimension-group path adds roughly 10 ms over the same payload without one, and measures the same at 10 group keys as at 552 — the count `FSIBSIS` reaches against its 43,848 series.

The series bucket wins any concept both levels describe. No structure declares one at two relationships today; the order is fixed so that one which later does is described by the statement made about it alone rather than by the one made about the set it belongs to.

59 dataflows change what a caller sees, `WEO` and the regional REOs among them. `USA.NGDP_RPCH.A` reports `unit: "PT"` where it reported `null`, and a query spanning indicators gives each series its own: `USA.NGDPD.A` is `USD` at scale 9 while `USA.NGDP_RPCH.A` is `PT` at scale 0. On `FSICDM`, where `UNIT` is declared against SECTOR + INDICATOR + TRANSFORMATION rather than the indicator alone, the six transformations of one distribution report separately: `USA.S12CFSI.AQ14.WQ1.Q` and its sibling quartiles are `PT` while `USA.S12CFSI.AQ14.WGTK.Q`, the kurtosis, is `_Z`. The other 105 declare a dimension-group unit their payloads never populate (see Known Limitations).

### 17. A group the portal ships empty is recovered by an attributes-only request

Decision 16 reads whatever the payload carries, and the portal does not always carry it. A key that combines codes with `+` on the very dimension a group is declared against, with no position using `*`, comes back with that group's definition holding no `values` at all — so nothing indexes, and `WEO`'s `USA.NGDP_RPCH+NGDPD.A` reported no unit for either series while `USA.NGDP_RPCH+NGDPD.*` reported `USD` and `PT` for the same two. Two spellings of one query disagreeing, with nothing in either response saying which is right, is worse than the missing value.

Nothing in the response can be repaired, so the values have to be asked for again in a shape the portal answers. Two request parameters and one request decide what that costs, and each was measured against the live portal rather than reasoned about:

| Approach | `WEO` `USA.NGDP_RPCH+NGDPD.A` | `PPI` `USA.PPI.POP_PCH_PT+IX.A` |
|:--|--:|--:|
| Re-request with a position widened to `*`, filter locally | +6,589 B | +120,839 B |
| Split the `+` list into one request per code | 2 requests, 10,654 B | 2 requests, 13,649 B |
| Widen a position, `attributes=series&measures=none` | **+6,540 B** | **+4,045 B** |

`measures=none` drops the observation values and `attributes=series` drops the observation-attached attribute rows, which is what separates the last row from the first: `measures=none` alone still returns a row per period wherever a dataflow carries observation attributes, and on `PPI` that is 85 KB rather than 4 KB. The probe requests neither periods nor observations. A data query uses `c[TIME_PERIOD]` independently (decision 9).

Which position is widened is the whole cost. Any `*` restores the values, and on `WEO` the choice runs from 6.5 KB for FREQUENCY to 80 KB for INDICATOR and 220 KB for COUNTRY; on `GFS_BS`, COUNTRY reaches 2 MB over 17 seconds. The probe therefore widens the position with the smallest codelist, excluding the dimensions the suppressed group is declared against, since widening one of those multiplies the group rows themselves. Codelist sizes come from the DSD, which the query has already fetched and cached. Across all 163 dataflows that declare a dimension-group unit, that rule picks a codelist of at most 34 codes — the frequency dimension on 109 of them and a narrow indicator or transformation dimension on the rest — which is what holds a probe to kilobytes: over a literal key it measured 1.7–6.5 KB, and a deliberately wide 30-country `+` list on `CPI` reached 32 KB.

The two responses index their `values` lists independently — `PPI` returns TYPE_OF_TRANSFORMATION as `["IX", "POP_PCH_PT"]` for one key and the reverse for the other — so a recovered value is carried by the codes its group names, never by the slot indices it arrived under. Rows are matched to concepts exactly as decision 16 matches them: by the slots the attribute's own relationship names, so a probe row filed under a different subset cannot answer for it. The widened position is never a group dimension, so the probe's group rows cover exactly the code combinations the original key named — a widened response is broader in series but not in groups. Checked against per-series ground truth across 26 dataflows and 52 series, every recovered unit matched what the same series reports on its own literal key, `FSICDM`'s three-dimension relationship (`WQ1` → `PT`, `WGTK` → `_Z`) and `QGDP_WCA`'s reversed one included.

The probe needs series to annotate, an affected `+` position and no existing `*`. For coded attributes the definition has empty `values`. For requested text attributes the decoder checks the matching group rows themselves because literals have no codelist even when populated. A country note attaches to `COUNTRY` alone, while WEO group text attaches to `COUNTRY` and `INDICATOR`.

Everything about the probe is bounded and optional: one GET, never retried, its own 10-second cap cut to what is left of the call's budget (decision 30), and every failure path — non-200, unparseable body, a body without SDMX data, timeout, a spent budget, a structure that will not resolve or has no position to widen — returning the query's observations unchanged. It sits on the success path of a working query, so it may add a unit but never an error. Measured live, it adds ~0.25 s to an affected query and nothing at all to an unaffected one.

A failed probe is still disclosed, because the `null` it leaves is not the `null` of a dataflow that publishes no unit, and a caller cannot tell the two apart from the value. The service separates the exits by whether a probe response was read: one that answered and carried no value confirms the absence and reports nothing, while every other exit once the four conditions hold reports the concepts it left unrecovered, with the widened key when one was built. The tool turns that into `unresolved_attributes` — the concepts, the series still null for one of them, and guidance to retry or to query the widened key (`USA.NGDPD+NGDP_RPCH.*`, which matches every FREQUENCY code). The `notice` slot is not used, so the field reads the same whether or not a notice also applies. A cancellation by the caller is not a probe outcome: it is rethrown rather than reported as a disclosure on a result nobody is waiting for.

### 18. Filters match every word across fields

`filter`, `codelist_filter` and `indicator_filter` split on whitespace and commas. Each word must appear in the ID or name, or for catalog `filter` in the full description. A comma-only filter matches literally. Different words can match different fields. Literal case-insensitive substrings remain valid alongside variants that ignore accents and normalize curly quotes. In prose only, dashes between letters can be omitted. A code used as its own fallback label retains ID punctuation. Definitions stay outside the search.

Rejected:
- Splitting on whitespace only: `product,` keeps its comma and still misses.
- Stripping punctuation from token edges: `St.` becomes `st`, and its `WEO` COUNTRY matches grow from 5 to 55.
- Requiring every token to match the same field: `NGDP_RPCH percent` misses, because the code is in the ID and the word is in the name.
- Fuzzy or ranked search: heavier, and harder to predict than an AND of tokens.

### 19. Availability requests name the dataflow by agency, id, and version

Both availability requests (the key-scoped and dataflow-wide probes behind `no_data`, and the uncapped constraint behind `available_only`) named the dataflow by bare id. The portal resolves a bare id as `all:<id>(latest)`, and for `GPT`, published by `IMF.SPR`, that answers HTTP 404 `No such dataflow found: Dataflow=all:GPT(latest)`, while `IMF.SPR,GPT,1.0.1` answers with an 821-series constraint. `available_only` reported the 404 as a retryable outage that could never clear, and the `no_data` diagnosis degraded to its generic message.

Both builders now send the SDMX 2.1 flow reference `{agency},{flow_id},{version}`, the identity the data request already uses, taken from the catalog entry the dataflow resolved to. Each part is URI-encoded and joined with literal commas (the portal also accepts `%2C`). A discovery key is sent in full with `+` encoded as `%2B`, except that all wildcards use the unscoped URL. Coverage lists codes per dimension, so their Cartesian product can include unpublished combinations. A zero-series scope succeeds with empty lists and a notice to broaden the key.

### 20. Key codes resolve against the codelist before the data request

The portal matches codes case- and whitespace-sensitively and answers an unknown code with HTTP 200 and zero series. Sent as-is, `US.NGDP_RPCH.A`, `usa.ngdp_rpch.a`, and ` USA.NGDP_RPCH.A` all reached the `no_data` diagnosis, which blamed coverage ("this code has no coverage in this dataflow") for what was a spelling, and a bad later code (`USA.NGDP_RPC.A`) drew a capped list of available codes that could omit the intended one. `dataflow_id: "weo"` failed as `dataflow_not_found`.

`imf_query_dataset` now trims the key, each position, and each `+` member, then resolves every code against its own dimension's codelist from the DSD it already fetched — an exact spelling first, then a case-insensitive match. The canonical key drives the data request, both availability probes, messages, and the `key` echo. A code with no match fails as `invalid_key_code` before any data request, and every failing position is reported in one error with up to five nearest codes (a listed IMF alias target or ISO counterpart alone, otherwise codes the input prefixes, in codelist order, or failing that, codes one edit away) and the dimension it belongs to when another dimension's codelist holds it (`NGDP_RPCH.USA.A`). `*` and positions whose codelist resolved empty pass unchecked, so a valid code with no series still gets the availability diagnosis; empty `+` members never reach the check (decision 27). A `*` inside a `+` list fails as `wildcard_in_code_list`: the portal ignores it there, so `USA+*.NGDP_RPCH.A` returns USA alone where `*.NGDP_RPCH.A` returns 210 series. `dataflow_id` resolves the same way against the catalog in all three entry points; no two of the 222 catalog ids differ only by case.

Rejected:
- Upper-casing the key: codelists carry mixed-case codes (`BofAML` and `IfWKI` in `CL_ORGANIZATION`), so only the codelist knows a code's spelling.
- Asking the availability constraint which codes exist: an upstream request on every query, where the codelist is already cached with the DSD.

### 21. Observation status resolves inline, and a not-available status is padding

`STATUS` was decoded only through its attribute's `values` list. Every dataflow checked that declares it (`CPI`, `ER`, `COFER`, `FAS`, `GFS_SOO`, and the rest) ships the definition with no `values` and carries the flag itself in the observation cell — `ER`'s `[null, null, 0, "T"]` — so every observation reported `status: null`. STATUS now resolves the way series attributes do: through `values` when the definition has them, and as the literal the cell carries otherwise.

Seven dataflows name the flag `OBS_STATUS` and declare no `STATUS`: `NA_MAIN` and `SDG` ship it coded (index `0` is `A`, a normal value), and `GS_ED`, `GS_LEPM`, `GS_LGRGHTS`, `GS_CGI` and `GS_ATF` declare it uncoded and leave it empty on every latest observation. The flag is located by concept, as unit and scale are (decision 15): `STATUS`, then `OBS_STATUS`. Confidentiality flags (`CONF_STATUS`, `CONFIDENTIALITY_STATUS`) are never read as it.

A row with no populated measure and no status is calendar padding, carried for periods before a series starts, and `imf_query_dataset` drops it. Once statuses decode, null values arrive flagged too. A sweep of live payloads across the catalog found `NA` (`GFS_SOEF`, `FAS`, `FSIBSIS`), `n.a.` (`CPI`), `na` (`FSIBSIS`), `T` (`ER`), `C` (`IIPCC`), `B` and `K` (`MFS_*`), `NP`, `ND`, `N/D`, `nd`, `n.d.`, `-`, `.`, `o`, and free-text removal notes on `FAS` (`/temporarily removed …`, `… - Removed - Temp`). `NA`, `n.a.` and `na` say only that the value is not available, which the null already says, so a row with no populated measure whose only status is one of them (compared case-insensitively) is dropped as padding as well. Any other status says something the null does not, and that row is kept, inline and on the canvas.

Rejected:
- Adding `ND`/`n.d.`, `NP`, `-` or `.` to the not-available set: each has another reading (not disclosed, not published, nil), and dropping a row that carries one would discard it.

### 22. Forward `last_n_observations` only without an end bound

"The latest value for every country" fetched the full history: `CPI` `*.CPI._T.YOY_PCH_PA_PT.M` is 2,931,133 bytes and 64,422 observations across 191 series, and `?lastNObservations=1` is 26,777 bytes, one observation per series. The portal honors `lastNObservations` per series, so the parameter is worth forwarding, but three of its behaviors decide when:

- The widened upper margin can contain newer rows that displace observations inside the requested range. With `end_period`, apply N locally. A start bound alone cannot displace newer rows, so the portal can apply N.
- It counts null padding toward N, and some series end in padding: `JAM.CPI._T.IX.M` ends `2026-M07` = 152.7, then a null `2026-M08`. At N=1 that series' only row is padding, the drop (decision 21) removes it, and the series vanishes. Padding can hide a real row only in a series that came back with N cells, padding among them, so then the request is repeated without N but with the same time filter and N is selected locally. A series that came back shorter than N came back whole, padding included, and dropping that padding loses nothing; a response with no padding is each series' last N cells, already the answer. Of 83 dataflows scanned at N=1, 34,749 series in 7 dataflows end in such a row; `*.CPI._T.YOY_PCH_PA_PT.M`, `WEO`, and `QNEA` have none.
- It accepts values up to 2,147,483,646 with the same `dataSets` as the plain request; 2^31 − 1 draws an HTTP 403 gateway page and 2^53 − 1 an HTTP 400. Without an end bound, every N up to 2,147,483,646 is forwarded, and a larger one is not sent: the request goes out without `lastNObservations`, which returns the requested window, and N is applied locally to the whole result, so it needs no notice. Re-fetching whenever a forwarded response carried any padding cost a request for nothing: at N = 10,000, CPI `*.CPI._T.IX.M`, every series of which is shorter than N and so comes back whole, took two requests, 14.6 MB and about 21 s, where the forwarded request alone returns the same 66,881 rows in one 7.3 MB response.

Final selection runs after local filtering. The count, preview and staged table all reflect the selected rows, and both channels echo N.

Rejected:
- Forwarding N with an end bound can empty an otherwise populated historical window.
- Selecting locally only: exact, but it always downloads the full history and gives up the saving on keys whose series end in data.

### 23. The caller controls inline selection

Without DataCanvas, every selected observation and its metadata return inline. Cutting a time-ordered page by character count made pagination depend on row width. A single period can exceed any such cut, leaving no way to advance by time. Callers can narrow the key, specify period bounds, or request the last N observations per series.

The dataframe tools are gated on canvas presence with `disabledTool()`. Without a canvas nothing is staged, so `imf_dataframe_describe` and `imf_dataframe_query` could only fail with `canvas_not_found`. All three leave `tools/list` and stay in the landing inventory with `CANVAS_PROVIDER_TYPE=duckdb` as the hint, and `imf_dataframe_drop` keeps its own flag on top. The gate reads `CANVAS_PROVIDER_TYPE` at module load, because tools register before `setup()` wires the canvas instance; the `duckdb` default therefore lives in `src/config/canvas-default.ts`, the entry point's first import, which loads `./.env` first so a value set there wins, and sets the default before any tool module is evaluated. Both gates read their one variable through its schema field and never throw: a full config parse at module load would surface an invalid variable as a raw stack trace ahead of `createApp()`. An invalid value leaves the gated tool off, and startup then stops on it with the framework's banner — `createApp()` parses the framework config, `setup()` the server config.

### 24. Scale is the power of ten a series is published in

`SCALE` (`UNIT_MULT` on `NA_MAIN`) was described as a factor to apply to the values. Most flows supply base units directly. On every dataflow checked with a non-zero scale (`WEO`, `BOP`, `IL`, `MFS_MA`, `COFER`, `GFS_SOO`, `IMTS`), the value matches a scale-0 sibling or a known aggregate in base units: `WEO` `USA.NGDPD.A` 2024 is 29,298,025,000,000 at scale 9, and `BOP` reports the US current account at the same magnitude at scale 6. A caller following the old description was off by up to 10^9.

For `IMF.STA`’s `AI_HUB_AI_INVESTMENT` only, scale `6` denotes values supplied in millions. The decoder shifts the primary decimal exponent by six before converting to a number, retaining the original scale code. `SDG` can also report `UNIT_MULT=6` while sending base units, so a blanket conversion would multiply its values twice.

Scale is described as the power of ten the IMF publishes the series in, and each description that reaches a caller says values are in base units: `value`, both `scale` fields, and the tool description, which is the only text a canvas row's `scale` column has. In `content[]`, `"0"` renders `published in units`, any other code N renders `published in units of 10^N`, and the observation table's value column reads `Value (base units)`. `structuredContent` and canvas rows keep the raw code.

Rejected: a divisor or published-figure field. The published figure is `value / 10^scale`, one step from two fields every response carries, and a field on every series or row spends response budget on nothing new.

### 25. A limit past the per-call cap serves the cap and says so

A count above what one call serves has one reading — as much as one call serves — so rejecting it costs a round trip and returns nothing. A `limit` above the page cap returns the cap and echoes `requested_limit` and `applied_limit` in the enrichment block, which reaches `structuredContent` and the `content[]` trailer, so a capped page never reads as complete; each reduction also logs one line and increments a counter. `total_count`, `matched_count`, `next_offset`, and the catalog's next-offset notice keep describing the page actually returned, and that notice opens by naming the per-call maximum. There is no separate ceiling above the cap.

The caps are sized to the data (2026-12-15):

| Page | Cap | Sizing |
|:-----|--:|:-------|
| Dataflows (`imf_list_databases`) | 1,000 | more than four times the whole catalog, 237 dataflows with vintages |
| Codes, or hierarchy nodes, in one dimension (`imf_get_database`) | 5,250 | holds the longest codelist a catalog dimension uses (`SDG` `CUST_BREAKDOWN`, 5,001 codes). Definitions can increase the response size. |
| `missing_series` entries (`imf_query_dataset`) | 5,000 | about 550 KB of `structuredContent` on `WEO` keys when each entry carries a range (decision 28) |

`last_n_observations` only selects, so it has no page size and takes any whole number from 1 (decision 22); N past a series' length returns the series whole.

Previews without `dimension_id` stay at 50 codes per dimension, as does the `imf://database/{dataflow_id}` resource.

The count schema does its own integer check (`src/mcp-server/count-limit.ts`). `z.number().int()` advertises and enforces a maximum of 9007199254740991, which would put a `maximum` in `tools/list` for an input with none; the schema instead advertises `{"type":"integer","minimum":1}`, and a fractional value still fails as `invalid_type`.

`IMF_CLAMP_LIMITS=false` restores rejection: a `limit` or `missing_series_limit` above its cap fails validation, `last_n_observations` above 1,000,000 does too, and each schema and description states its maximum. The default is `true`. The switch is read once, when the tools are defined, like `IMF_ENABLE_DATAFRAME_DROP`.

Rejected: removing the caps, which would leave discovery pages unbounded.

### 26. A blank optional input is unset

Form-based clients send every optional field they display as `""`. `agency_id: ""` failed as `dataflow_not_found`, `codelist_filter`, `dimension_id`, and `filter` failed their `min(1)`, the paging and enum fields failed their types, and a whitespace-only period failed `invalid_period_format`. On the three SDMX tools, every optional input sent as `""` or whitespace only is now unset: defaults and auto-detection apply, and nothing blank reaches an upstream request. One preprocess wrapper (`src/mcp-server/optional-input.ts`) does it, and `toJSONSchema` emits only the inner schema, so `tools/list` is unchanged. The framework's numeric- and boolean-string repair does not reach a field routed through a preprocess, so the wrapper repeats it with the same rule (`"50"` → 50; `"01"` and `"1e3"` stay rejected).

A non-blank `agency_id` or `version` is trimmed and matched case-insensitively, since no two catalog agency ids or versions differ only by case, and the resolved catalog spelling drives every request. One that names no catalog entry still fails `dataflow_not_found`, and when the `dataflow_id` exists under another agency or version, the message names them (`version: "9.0.1"` → `It exists under IMF.RES 9.0.0`) and says to omit `agency_id` and `version`; that error's recovery hint then points at `imf_list_databases` instead, so `content[]` does not repeat the advice. A padded non-blank `start_period`/`end_period` is trimmed like the key, rather than failing `invalid_period_format`.

Rejected: a `z.union` with `z.literal('')` per field, which leaves every handler testing for `''` and also switches off the numeric repair.

### 27. The key is normalized before any check, and the data request fails without upstream detail

An empty `+` member passed the key checks and reached the portal, which ignores it: `USA+.NGDP_RPCH.A` returned USA while echoing the malformed key, and a position of only empty members (`+.NGDP_RPCH.A`, `USA.NGDP_RPCH.+`) counted as non-empty, skipped the codelist check, and failed as `no_data` blaming code `'+'`. A repeated member was sent as-is and counted toward the portal's URL limit. The trim step now drops empty and repeated members (after codelist resolution too, so `usa+USA` is one member), and a position left with none fails as `empty_key_segment`. Every check, the data request, and the `key` echo see that normalized key, and the handler keeps its codes per position (`keyMembers`) for anything that counts requested series. Scoped availability uses the same validator. A joined set of whole keys folds only if its distinct tuples cover the exact Cartesian product. A sparse grid or mixed wildcard and literal position fails as `key_dimension_mismatch`.

The portal's IIS front end refuses a long data URL with HTTP 400 and an HTML "Bad Request - Invalid URL" page: an encoded key of 1,524 characters was accepted and 1,531 refused (WEO, 2026-10-16), and a 28,000-character request line drew HTTP 431 through a loopback proxy. `fetchData` classifies a 400 carrying that page, a 414, or a 431 as `key_too_long` (`InvalidParams`, not retried), and the tool names the position whose codes are longest. Every other data-request failure carries the service's own message and no upstream body, URL, or host in its `data` — the boundary the catalog fetch already applies (`IMF_BASE_URL` can name a private mirror). One a later call can get past carries a declared reason (decision 30); a 401/403/404, reachable only through a misrouted `IMF_BASE_URL`, keeps its code and status with none. The attributes-only group probe (decision 17) never fails a query, but its debug line goes through `ctx.log`, which reaches the client, so it names a failure by error code, source, and status only.

Rejected:
- A key `pattern` in the schema: it cannot name the position and dimension, which the handler's errors do.
- A measured pre-request length cap: the limit belongs to the portal's front end (and to any proxy in front of it), so a fixed cap would either reject keys the portal accepts or miss ones it refuses.

### 28. A requested series that returned nothing is named

The portal answers a `+` key by omitting every requested series that has no data, with HTTP 200: `WEO` `USA+ASM.NGDP_RPCH.A` comes back as USA's series alone, and `CPI` `USA+VEN.CPI._T.YOY_PCH_PA_PT.M` over 2020-M01 – 2020-M03 as USA's three rows, while VEN's data spans 2011-M01 – 2016-M12. The same series queried alone fails as `no_data` or `no_data_in_range`, so a comparison dropped a country without a word, and a single returned series carries no per-series list that could show the gap.

A requested series is one cell of the product of the codes at each position (`keyMembers`, decision 27), a `*` position kept as `*`: `USA+ASM.NGDP_RPCH.*` requests `USA.NGDP_RPCH.*` and `ASM.NGDP_RPCH.*`. A cell is returned when an observation in the full result — after the padding drop and the range filter, before staged-preview selection — carries its codes at every literal position.

For a bounded query, one history request without dates or N checks the listed page only. It combines the page’s codes per position, retains wildcards and ignores combinations outside the page. An empty page skips the request. History supplies `no_data_in_range` and the span, or `no_data` when absent. If the lookup fails, the returned observations survive, the affected entries say `not_checked` without a span and a notice explains why. Cancellation still propagates. Without bounds no extra history read is needed.

`missing_series_limit` (default 20, maximum 5,000) and `missing_series_offset` select a page in key order. `missing_series_count` is the total. `missing_series_next_offset` points to the next page while entries remain. An offset past the end returns an empty list, the full count and a notice. Each page repeats the live query. Page selection does not affect placement.

Each returned series falls in exactly one cell, so the total is the cell count less the returned cells. A cell is numbered by its place in key order, the last position varying fastest, so the page is computed rather than walked to: each returned series' number is sorted, and the offset moves past every returned number at or before it. The numbers are `BigInt`, since a key the portal accepts can name more than 2^53 cells (the count is rounded above that). Work grows with the returned series and the page size, never with the offset or the number of cells. The calculation avoids Cartesian expansion. A key without `+` has one cell, which a successful result returned, and a key with every cell missing still fails as `no_data` or `no_data_in_range`, so neither changes. `last_n_observations` selects after the computation and never empties a series, so it never produces an entry.

Rejected:
- Rendering the miss through the `notice` slot: a list with a reason per series is data the caller acts on, and the structured channel needs it as fields.
- Probing availability for each missing series: an upstream request per series, where the data response and the range filter already decide both reasons.

### 29. A reference period is located by concept, on the series row and the observation

An index level means nothing without its base, and the base differs by country: `CPI`'s 191 monthly headline index series carry 81 distinct reference periods. The portal publishes it at two scopes, under three series-level ids, and the tool returned neither, so `USA.CPI._T.IX.M` came back as `154.52` with no sign that it is indexed to `2010A`.

The series value is located by concept, as unit, scale, and precision are (decision 15): `COMMON_REFERENCE_PERIOD` (`CPI`), then `REFERENCE_PERIOD` (`PPI`, `PI`, `PI_WCA`, `ITG`, `LS`), then `REFERENCE_PERIOD_REPORTED` (`QNEA`, `ANEA`). The observation value is `CPI`'s and `GS_LEPM`'s observation-level `REFERENCE_PERIOD`, resolved the way `STATUS` is (decision 21), a coded cell through its definition's `values` and an uncoded one as its literal. Both pass through exactly as published — `2010A`, `2016M12`, `2010=100`, `Multiple`, `APRIL 2016 - JUNE 2016=100` — and are never parsed, normalized, or read as a `time_period`. Neither scope fills in for the other: a series-level `Multiple` (`CPI` `KNA`, `LBY`) says the observations carry their own, and `KNA`'s 2024-M09 is `2010M1` where 2024-M10 is `2010A`.

Each reference-period field is present only where the IMF publishes it. The staged observation table always has `series_reference_period` and `reference_period` columns, with NULL for missing values, so the same SQL works across dataflows.

The concept is read from the series row only. `CTOT` declares `REFERENCE_PERIOD` at dimension-group level and publishes no value for it across 2,184 series, so it stays out of the group lookup and the suppressed-group probe (decision 17), where it could only spend a request recovering nothing. Padding detection and the `last_n_observations` re-fetch ignore it.

Rejected:
- `BASE_PER` (`SDG`, observation level): null on all 2,577 series.
- `REF_PERIOD_DETAIL` (`NA_MAIN`): a different, deprecated ESTAT concept.
- Falling back from one scope to the other: a series-level `Multiple` copied onto observations, or one observation's base promoted to its series, states a base the portal did not publish.

### 30. One budget per call, and a declared reason for every transient data failure

Every upstream read wrapped a 30-second request in up to three retries with no overall deadline, so one read could run past two minutes against a hung portal, and `imf_query_dataset` chains several (catalog, structure, data, the group probe, the `last_n_observations` re-fetch, the availability lookups behind `no_data`). MCP SDK clients give up after 60 seconds by default, so a failure the server would have classified reached the caller as a client-side timeout, with the reads still running behind it.

Each call now has one 45-second budget (`CALL_BUDGET_MS`) for upstream requests, shared by every read it makes and by every retry and backoff inside them. The service keys it on the call's `Context`, so the first upstream read starts it and every later read draws on what is left — tools and the resource alike, without each handler threading a deadline through. A retried read passes the remainder to `withRetry` as `deadlineMs` and caps each attempt's timeout at it; a single request (the group probe, an availability lookup) caps its own timeout the same way; a read that starts with nothing left sends no request. Against a portal that never answers, a data request gets two attempts — 30 s, then the 14 s left after backoff — and the call settles at 45 s. A cancellation by the caller outranks the budget at every point and stays `RequestCancelled`: the catalog, structure, and availability reads rethrow it untouched rather than relabel it `dataflow_list_unavailable`, `structure_unavailable`, or `availability_unavailable`, or read it as a missing availability answer, and the structure read skips its fallback request.

45 seconds leaves 15 for decoding, staging, and formatting. The heaviest calls measured — `CPI` `*.CPI._T.IX.M` (7.3 MB, 66,881 observations) and `IRFCL` `*.*.*.D` (3.8 MB, 126,917 observations) — spend 8–11 s upstream and 1–2 s after it, and no single request can succeed past its own 30-second timeout, so the budget cuts no call that completes inside a client's 60 seconds today. It is not configurable: the 60 seconds it guards is the client's default, which the server cannot see, and `IMF_REQUEST_TIMEOUT_MS` stays a per-request timeout that the budget caps.

Data-request failures a later call can get past now carry a declared reason, one per code: HTTP 429 is `rate_limited` (`RateLimited`, with the portal's `Retry-After` as `retryAfter` when it sent one), and a 5xx, an unreachable portal, a timed-out attempt, a body that is not JSON, a 200 without the data its reader needs, or a spent budget is `data_unavailable` (`ServiceUnavailable`, a 504 or a timeout included, since the remedy is the same). Both are `retryable` and keep `retryAttempts` from the exhausted retry. A spent budget on the catalog or structure read reuses `dataflow_list_unavailable` and `structure_unavailable`, both `retryable`, as every contract that declares them says; a cut group probe reports through `unresolved_attributes` and never extends the call.

A 200 is usable only when it carries what its reader needs, and anything else is an upstream failure, never an empty result. The check is for the required parts, not for an `errors` key, and it runs before the body is cached or decoded. The catalog needs a nonempty `data.dataflows` array. A data response, and the group probe's, needs a first dataset and the structure it points to with nonempty series and observation dimensions; the portal sends all of them on every answer, an empty one included, whose dataset only lacks its `series`, so that answer stays `no_data`. `null`, a scalar and an array fail the same check rather than raising a `TypeError`. Each check throws inside the retried read, so one bad body followed by a good one succeeds and bad ones through the retries fail within the call budget, as `dataflow_list_unavailable`, `data_unavailable`, or, for the probe, an `unresolved_attributes` entry. A failed catalog read caches nothing. The availability lookup behind `no_data` is usable only with its `series_count` annotation, read from that annotation alone, so one without a number cannot take the next annotation's; a `series_count` of 0 is usable and still names the uncovered code or the empty dataflow.

Rejected:
- A configurable budget: a value above 60 seconds brings back the client-side timeout it exists to prevent.
- A budget started explicitly in each handler and passed to every service method: the `Context` already is the call, and a handler that forgot to pass one would get a fresh budget per read.
- Keeping `Timeout` for a timed-out data request: one reason would then span two codes, and a caller retries both the same way.

### 31. The availability end is the last day with data

The SDMX 2.1 availability constraint states its time coverage in two annotations, `time_period_start` and `time_period_end` (its cube region carries no `TimeRange`), and they bound a half-open interval: the start is the first day of the earliest period, the end the day after the latest one closes. `WEO` `USA.NGDP_RPCH.A` publishes 1980–2031 under `1980-01-01` and `2032-01-01`; `CPI` `USA.CPI._T.IX.M` ends at `2026-M09` under `2026-10-01`; `CCI`'s one-observation daily series `G001.SLT_MM.WORLD.D` (`2025-02-18`) reads `2025-02-18` and `2025-02-19`. Relayed verbatim, the end read as a period with data, and as `start_period` it selected nothing: `WEO` `USA.NGDP_RPCH.A` from `2032-01-01` failed as `no_data_in_range`.

Both bounds are now read as calendar days: the start as published, the end moved back one day, so `time_period_end` is the last day with data, inclusive (`2031-12-31`), in the `YYYY-MM-DD` form the start already had. An annotation that is absent or names no calendar day is null rather than its raw text. Every surface that carries the range reads the same values: `imf_get_database` with `available_only` on both channels, and `imf_query_dataset`'s `no_data` message, `data.availability`, and `data.dataflow_availability`. As `end_period` the two ends select the same rows; as `start_period` the inclusive one reaches the last period of every series that ends on that day.

Rejected:
- A period label per frequency (`2031`, `2026-Q3`): one constraint spans every frequency a dataflow publishes (`CPI` reports `A`, `Q`, and `M` under one end, and their latest periods differ), so a label would take a constraint request per frequency. A date names the edge for all of them and is already an accepted bound.
- Keeping the exclusive end and describing it as exclusive: the misreading and the `start_period` trap stay, and every "Available time range" rendering would need a caveat.

### 32. A staged result carries a preview bounded by count

With DataCanvas on, `WEO` `*.*.A` with `last_n_observations: 1` (8,199 series) failed as `response_too_large` and staged nothing. A staged response carried every series' `series_metadata`, about 560,000 serialized characters before any observation, and filled its observation preview to the 100,000-character budget. The staged table already holds `unit`, `scale`, `decimals`, and `series_reference_period` on every row, so the inline list was a second copy of the inventory, and the copy that could not fit.

A staged result, from an automatic spill or `output_mode: "canvas"`, now carries a fixed preview and is never measured against the budget (`STAGED_PREVIEW_SERIES`, `STAGED_PREVIEW_OBSERVATIONS`):

- `series_metadata` lists the first 20 series in result order, or all of them, and `series_attributes` stays entry 0.
- `series_count`, present only when the list is cut, is the number of distinct series on the table.
- `observations` holds the first 100 rows in result order and ends before the first row of a series the list leaves out. Every inline row has its entry, and the rows stay a prefix of the order (decision 9).
- When the preview omits series, the guidance supplies SQL for retrieving their full attributes in a stable order.

Every series stays reachable through the observation table. The companion lookup table identifies every distinct dimension/code pair in the staged selection.

Rejected:
- Cutting the list only when it cannot fit and filling observations to the remaining budget: it keeps a character budget on the staged path, and rows past the 20th series would carry no unit on either channel.
- A `series_metadata_truncated` flag: `series_count` beside a shorter list already says so.

### 33. A canvas the result cannot be staged on fails with this tool's recovery, and `auto` at the cap degrades

`imf_query_dataset` acquires a canvas whenever a result spills or `output_mode` is `canvas`, and two refusals from acquisition reached callers undeclared, carrying the framework's hints. A stale `canvas_id` (past its TTL, or lost on a restart) failed as `canvas_not_found` with a hint to re-run the tool that produced the id, which is this one, and resending the id fails again. A call without `canvas_id` while the tenant was at its canvas cap failed as `canvas_capacity_exhausted` after its data was fetched, in `auto` mode too.

Both are now caught at acquisition and re-raised through `ctx.fail` with `{ cause }`. `canvas_not_found` says to omit `canvas_id`, an optional destination here, to stage onto a fresh canvas, and that the expired canvas's tables must be staged again. `output_mode: "canvas"` at the cap fails as a declared, retryable `canvas_capacity_exhausted` naming a held `canvas_id` or `output_mode: "auto"`. In `auto` mode at the cap the full result returns inline and a warning records the failed acquisition. Only `canvas_capacity_exhausted` takes the fallback; any other acquisition failure, and any failure once the caller's signal has aborted, propagates untouched.

`auto` degrades rather than failing because the caller never asked to stage, the data is already fetched, and under `MCP_AUTH_MODE=none` the occupied slots can belong to other callers. An HTTP server in that mode first replaces the least recently used canvas idle for 10 minutes, so the refusal means that every canvas was used more recently. An explicit `canvas` request fails, since the caller asked for staging; a stale id fails in either mode, since it is caller input the caller can fix.

Rejected:
- Naming `imf_dataframe_drop` in the capacity recovery: it drops a table, which frees no canvas slot.

### 34. Release dates and the dataset note ride the data request

The same key and quarter reads 56.324999742331 from `COFER_2025_OCT_VINTAGE` and 56.9453430175781 from `COFER`, and the release dates and the dataset's note identify the release and can explain the revision. The IMF publishes `PUBLICATION_DATE` and `UPDATE_DATE` as dataset attributes, and on some dataflows an English `METHODOLOGY_NOTES`, so every result returns them: `publication_date` and `update_date` always, as published and null where the dataflow publishes none, and `dataset_methodology_notes` with `include_methodology_notes`, null when the dataset has no note of its own. WEO's per-series `methodology_notes` stays as it was.

All three come from the data response itself, so they describe the release the observations came from. The portal sends dataset attributes only when the request names them. `attributes=` lists every id in the structure's attribute list, plus the release attributes the structure attaches to the dataset (`metadataAttributeUsages` with `attributeRelationship.none`), plus `METHODOLOGY_NOTES` on request when declared at dataset level or on `COUNTRY` alone. The cached structure keeps both id lists, under cache keys versioned so an older entry without them is never read. A structure that attaches none of them keeps the request it always had, and WEO keeps `attributes=all`.

A list replaces the attributes the portal sends by default, which is why it names the structure's own too: leaving one out drops the null cells that show a `lastNObservations` answer counted padding toward N (decision 22).

The portal answers HTTP 400 to an id its current structure lacks, and structures are cached for a day. When it refuses the list, the request is sent once more without it: the observations are the query's own, the dates and note are null, and `notice` says the release metadata could not be read, so that null is unknown rather than unpublished. A key too long for the portal still fails as `key_too_long` with no second request.

A dataset or country note uses a single localized entry `[{"en": "…"}]`. Its attachment determines whether it belongs in `dataset_methodology_notes` or the country map. Neither is repeated on every staged observation. A refused metadata request or failed group recovery makes missing notes uncertain. Check `notice` and `unresolved_attributes`.

WEO and its vintages use `attributes=all`. The decoder retains literal `COUNTRY` + `INDICATOR` text. `general_government_coverage` is available without opting in. With `include_methodology_notes=true`, the series can also include `debt_instruments`, `debt_valuation`, `accounting_basis`, `methodology_manual`, `reporting_year`, `historical_data_source`, `projection_basis`, `chain_weighted`, `harmonized_prices`, `employment_type`, `oil_trade_coverage` and `primary_domestic_currency`. These fields and coverage are omitted where unpublished.

Rejected:
- A separate cached request for the dataset's attributes: its dates can be an hour older than the values, and it needs its own timeout, cache and failure notice.
- `attributes=all` for every dataflow: answers 9 to 49% larger on the wide ones.
- Naming only the attributes the decoder reads: the portal then omits the null padding cells that trigger the `last_n_observations` re-fetch.
- Limiting release metadata to WEO: other dataflows publish their own dates, and a dataflow and its vintages disagree on values without them.

---

## Known Limitations

- **No `IFS` monolithic database.** The legacy IFS (exchange rates, reserves, money, prices, interest rates in one cube) no longer exists on `api.imf.org`. Equivalent data exists in component databases: `ER`, `IL`, `CPI`, `MFS_*`. Agents migrating from legacy IMF client code will need to update their database codes.
- **Empty series on bad keys.** A dimension key with unknown codes returns HTTP 200 with an empty dataset (`series` absent from the dataset) rather than a 4xx error, and matching is case- and whitespace-sensitive. Codes are therefore resolved against the DSD codelists before the request (decision 20): an unknown code fails as `invalid_key_code`, a `*` inside a `+` list as `wildcard_in_code_list`, and an empty key segment — including one whose `+` members are all blank — as `empty_key_segment`, rather than being sent and misreported. A code at a position whose codelist resolved empty is sent unchecked, so an unknown one there still comes back as `no_data` with availability context.
- **Shared DSDs list every flow that references them.** A `?references=all` DSD payload carries each dataflow sharing the structure, in an order the portal does not hold stable — `DSD_GFS` has returned different flows first across requests. Nothing on the payload marks which flow was asked for, so a flow's own identity (`name`, `version`, `agencyId`, `description`) is taken from the dataflow catalog entry, never from the structure payload's flow list.
- **WEO mixes actuals and projections.** Consult `latest_actual_annual_data` where supplied. The last observation can be a projection.
- **SDMX 3.0 rate limits.** IMF has not published explicit rate limits for the SDMX 3.0 portal. Live testing showed no rate limiting on sequential requests, but large multi-country queries can be slow (2–10 seconds). Each request has a 30-second timeout and up to 3 retries with exponential backoff, and every request a call makes, retries included, shares one 45-second budget (decision 30); an HTTP 429 fails as `rate_limited`.
- **Some dataflows declare a unit and ship no value for it.** Series, group and agreeing observation values are checked (decisions 15–16), but a structure can declare `UNIT`, leave its `values` empty and omit `dimensionGroupAttributes` altogether — `CPI` does this for every key shape, as do `QNEA`, `MFS_*`, `IRFCL` and a long tail, and `AEA` does the same for its series attribute. `unit` is `null` there because the portal carries nothing to report, not because the decode misses it. 59 of the 164 flows that declare a dimension-group unit actually populate it.
- **A `+` key suppresses dimension-group attributes upstream; the values are recovered by a second request.** When a key combines codes with `+` on the very dimension a group is declared against and no position uses `*`, the portal ships that group's definition with empty `values` — `WEO`'s `USA.NGDP_RPCH+NGDPD.A`, which also omits `dataSets[0].dimensionGroupAttributes` altogether, and `PPI`'s `USA.PPI.POP_PCH_PT+IX.A`, which keeps the block and files only other groups' rows in it. A `+` on any other dimension is unaffected (`USA+GBR.NGDP_RPCH.A` resolves normally), and so is a key with no `+` at all. The response cannot be repaired after the fact, so a probe request recovers the values (decision 17) and both key shapes report the same unit; when the probe fails, `unresolved_attributes` says so.
- **Time filters.** The portal ignores legacy `startPeriod` and `endPeriod`. The server uses a widened `c[TIME_PERIOD]` and filters locally (decision 9). Empty windows and partial comparisons can require history reads (decisions 10 and 28).
- **`lastNObservations` counts padding.** If padding can hide rows the server repeats without N. It omits N for an end bound or values above 2,147,483,646 (decision 22).

---

## API Reference

### Base URL

```
https://api.imf.org/external/sdmx/3.0
```

No authentication required. No API key header needed.

### Endpoint Patterns

| Operation | Path Pattern | Example |
|:----------|:-------------|:--------|
| List all dataflows | `GET /structure/dataflow` | `/structure/dataflow` |
| Get datastructure + codelists | `GET /structure/datastructure/{agency}/{dsd_id}/{version}?references=all` | `/structure/datastructure/IMF.RES/DSD_WEO/9.0.0?references=all` |
| Data query, 2019–2021 | `GET /data/dataflow/{agency}/{flow_id}/{version}/{key}` with `c[TIME_PERIOD]` | `/data/dataflow/IMF.RES/WEO/9.0.0/USA.NGDP_RPCH.A?attributes=all&c%5BTIME_PERIOD%5D=ge%3A2018-12-26%2Ble%3A2022-01-06` |
| Data query, each series' last N | `GET /data/dataflow/{agency}/{flow_id}/{version}/{key}?lastNObservations={n}` | `/data/dataflow/IMF.STA/CPI/5.0.0/*.CPI._T.YOY_PCH_PA_PT.M?lastNObservations=1` |
| Availability constraint (SDMX 2.1 base) | `GET /availableconstraint/{agency},{flow_id},{version}/{key}` — empty `{key}` for the dataflow-wide form (decision 19) | `/availableconstraint/IMF.SPR,GPT,1.0.1/` |
| Indicator index | `GET /structure/datastructure/*/*/*` and `GET /structure/codelist/*/*/*?detail=allstubs` | Batch reads at `/structure/conceptscheme/*/{ids}/*` and `/structure/codelist/*/{ids}/{version}` |
| Active commitments | `GET https://www.imf.org/external/np/fin/tad/extarr11.aspx` | `?memberKey1=ZZZZ&date1key=2025-12-31&tsvflag=Y` |
| Member history | `GET https://www.imf.org/external/np/fin/tad/extarr2.aspx` | `?memberKey1=30&date1Key=2025-12-31&tsvflag=Y` (Argentina) |

### Key Database Reference

| Database | Dataflow ID | Agency | DSD | Key Format | Notes |
|:---------|:------------|:-------|:----|:-----------|:------|
| World Economic Outlook | `WEO` | `IMF.RES` | `DSD_WEO` | `COUNTRY.INDICATOR.FREQUENCY` | Biannual; mix of actuals + projections |
| Balance of Payments | `BOP` | `IMF.STA` | `DSD_BOP` | `COUNTRY.BOP_ACCOUNTING_ENTRY.INDICATOR.UNIT.FREQUENCY` | Current/capital/financial accounts |
| International Investment Position | `IIP` | `IMF.STA` | `DSD_BOP` (shared) | `COUNTRY.BOP_ACCOUNTING_ENTRY.INDICATOR.UNIT.FREQUENCY` | Shares DSD with BOP |
| Exchange Rates | `ER` | `IMF.STA` | `DSD_ER_PUB` | varies | Bilateral and effective |
| Consumer Price Index | `CPI` | `IMF.STA` | `DSD_CPI` | `COUNTRY.INDEX_TYPE.COICOP_1999.TYPE_OF_TRANSFORMATION.FREQUENCY` | About 200 economies plus the Euro Area (`G163`); other group aggregates in `CPI_WCA` |
| International Liquidity (Reserves) | `IL` | `IMF.STA` | `DSD_IL` | varies | Gold, SDRs, FX reserves |
| GFS Statement of Operations | `GFS_SOO` | `IMF.STA` | varies | varies | Revenue, expenditure by government level |
| Monetary Aggregates | `MFS_MA` | `IMF.STA` | varies | varies | M1, M2, broad money |
| Global Debt Database | `GDD` | `IMF.FAD` | varies | varies | Public, private, total debt |
| Fiscal Monitor | `FM` | `IMF.FAD` | varies | varies | Fiscal balance, debt projections |
| International Trade in Goods | `ITG` | `IMF.STA` | varies | varies | Exports/imports by country |
| Bilateral Trade (by partner) | `IMTS` | `IMF.STA` | varies | varies | Direction of trade |
| COFER (Reserve Currency Composition) | `COFER` | `IMF.STA` | varies | varies | USD/EUR/etc. share of global reserves |

### Key Syntax

- Codes are dot-separated, one per dimension, in DSD `keyPosition` order — every position present, none blank
- `*` wildcards a position (`USA.CPI._T.*.M` → 6 series where `USA.CPI._T.IX.M` → 1); `+` combines codes at one position (`USA+GBR.NGDP_RPCH.A`)
- An empty segment is **not** a wildcard: `USA.CPI._T..M` returns HTTP 200 with zero series upstream
- `*` inside a `+` list is ignored: `USA+*.NGDP_RPCH.A` returns USA alone (1 series, where `*.NGDP_RPCH.A` returns 210)
- Codes are case- and whitespace-sensitive upstream: `usa`, ` USA`, and `US` each return HTTP 200 with zero series. The server resolves codes against the codelist before sending (decision 20)
- Economy codes are **ISO 3-letter** (USA, GBR, DEU, JPN, CHN, …) except in `REF_AREA` and `COUNTERPART_AREA`, which take 2-letter codes (decision 5)
- Supported frequencies include `A` (annual), `S` (semiannual), `Q` (quarterly), `M` (monthly), `W` (ISO weekly) and `D` (daily). Check the selected flow’s coverage.

### Response Shape (Compact SDMX-JSON)

```json
{
  "data": {
    "dataSets": [{
      "structure": 0,
      "action": "Replace",
      "series": {
        "0:0:0": {
          "attributes": [null, null, null, "9/30/2025"],
          "observations": {
            "0": ["-0.257"],
            "1": ["2.537"]
          }
        }
      }
    }],
    "structures": [{
      "dimensions": {
        "series": [
          { "id": "COUNTRY", "values": [{ "id": "USA", "name": "United States" }] },
          { "id": "INDICATOR", "values": [{ "id": "NGDP_RPCH", "name": "GDP, Constant prices, Percent change" }] },
          { "id": "FREQUENCY", "values": [{ "id": "A", "name": "Annual" }] }
        ],
        "observation": [
          { "id": "TIME_PERIOD", "values": [{ "id": "1980" }, { "id": "1981" }] }
        ]
      }
    }]
  }
}
```

**Decoding observations:** Series key `"0:0:0"` = indices into each series dimension's `values` array. Observation key `"0"` = index into `structures[0].dimensions.observation[0].values` → time label. Each row starts with one cell per `measures.observation` entry, defaulting to one measure, then the attribute cells (attribute order from `structures[0].attributes.observation`). An attribute cell is an index into its definition's `values` when the definition has them (a JSON number, as `DERIVATION_TYPE`'s `0`) and the literal itself when it does not; `STATUS` ships uncoded, so `ER`'s `[null, null, 0, "T"]` carries status `T` (decision 21). Arrays can stop short of the last attribute, which then reads as absent.

**Decoding dataset attributes:** a dataset-level attribute is on neither a series nor an observation: `dataSets[0].attributes` holds one cell per entry of `structures[0].attributes.dataSet`, positional as a series' row is, and the portal sends it only when the request's `attributes=` names the attribute. `PUBLICATION_DATE` and `UPDATE_DATE` are literal strings, kept as published; `METHODOLOGY_NOTES` is a one-entry list of `{ "en": "…" }` (decision 34). A cell the response does not define or leaves null reads as null.

**Decoding series attributes:** a series' `attributes` array is positional against `structures[0].attributes.series`, and each entry is an *index* into that definition's `values` — not the value. `SCALE` `[{ id: "9" }, { id: "0" }]` with an entry of `0` means scale 9, and `DECIMALS_DISPLAYED` `[{ id: "3" }]` with an entry of `0` means three decimals. An attribute definition that ships no `values` (e.g. `COUNTRY_UPDATE_DATE`) carries its literal inline instead, so the decode resolves through `values` when present and falls back to the raw entry when not. Every series in a multi-series response points into the same definition list at different indices — which is why the attributes are per series.

**Series attribute ids.** Which id names unit, scale, or precision depends on who authored the structure. A sweep of every dataflow's DSD attribute list (222 dataflows over 214 distinct structures) found seven series-attached spellings across the three concepts:

| Decoded attribute | Ids, in precedence order | Structures declaring the non-primary id |
|:--|:--|:--|
| `unit` | `UNIT`, `UNIT_MEASURE` | `SDG` (IAEG-SDGs) |
| `scale` | `SCALE`, `UNIT_MULT` | `NA_MAIN` (ESTAT) |
| `decimals` | `DECIMALS_DISPLAYED`, `DECIMALS`, `DECIMAL_DISPLAYED` | `NA_MAIN` (`DECIMALS`), `PCPS` (`DECIMAL_DISPLAYED`) |
| `reference_period` | `COMMON_REFERENCE_PERIOD`, `REFERENCE_PERIOD`, `REFERENCE_PERIOD_REPORTED` | `PPI`, `PI`, `PI_WCA`, `ITG`, `LS` (`REFERENCE_PERIOD`); `QNEA`, `ANEA` (`REFERENCE_PERIOD_REPORTED`) |

`PRECISION` (205 structures) and `SDG`'s `UNIT_MULT` attach to the observation, not the series, so they never appear in the list these indices are taken against. Observation-level scale and unit can supply missing series values by consensus (decision 15). `reference_period` is read from the series row only (decision 29); the observation's own `REFERENCE_PERIOD` (`CPI`, `GS_LEPM`) is a separate observation attribute, resolved the way `STATUS` is.

**Decoding dimension-group attributes.** An attribute whose DSD relationship names a proper subset of the series-key dimensions is not on any series' row. It sits in `structures[0].attributes.dimensionGroup`, and its values in `dataSets[0].dimensionGroupAttributes`, keyed by a partial dimension key:

```json
{
  "dataSets": [{
    "dimensionGroupAttributes": {
      ":0::": [null, null, 0, null, null, null, null, null, null, null, null, 0, null, null, null, 0, null]
    }
  }],
  "structures": [{
    "attributes": {
      "dimensionGroup": [
        { "id": "FUNCTIONAL_CAT", "relationship": { "dimensions": ["INDICATOR"] }, "values": [] },
        "…",
        { "id": "UNIT", "relationship": { "dimensions": ["INDICATOR"] }, "values": [{ "id": "PT" }] }
      ]
    }
  }]
}
```

The key has one slot per declared dimension — series dimensions in `dimensions.series` order, then the observation dimension — so `WEO`'s `COUNTRY.INDICATOR.FREQUENCY` plus `TIME_PERIOD` gives the four slots of `":0::"`. A slot the group constrains holds an index into that dimension's `values`; every other slot is empty and matches any code. Slot 1 of `":0::"` is INDICATOR's first code, which is what pairs the row with `USA.NGDP_RPCH.A`. Each row is positional against the `dimensionGroup` definition list exactly as a series' `attributes` array is against `series`, so position 15 of the row above is `UNIT`'s entry, an index into its `values` → `"PT"`.

Keys filed under different relationships share one map, so the mask alone does not say which attribute a cell belongs to. `FAS` files 184 keys constraining COUNTRY, 172 constraining INDICATOR, and 12 constraining TYPE_OF_TRANSFORMATION into the same object; a series matches one of each, and `UNIT`'s value is the one in the TYPE_OF_TRANSFORMATION row because that is the relationship `UNIT` declares. Each concept is looked up in the bucket its own relationship names, with the relationship's dimensions ordered against the key first — `QGDP_WCA` lists one of its relationships as `["TYPE_OF_TRANSFORMATION", "INDICATOR"]`, positions 2 and 1, which name slots `[1, 2]` only once sorted.

| Attribute | Ids, in precedence order | Flows declaring it in `dimensionGroup` | Flows whose payload populates it |
|:--|:--|--:|--:|
| `unit` | `UNIT`, `UNIT_MEASURE` | 164 | 59 |
| `scale` | `SCALE`, `UNIT_MULT` | 0 | — |
| `decimals` | `DECIMALS_DISPLAYED`, `DECIMALS`, `DECIMAL_DISPLAYED` | 0 | — |

Other dimension-group attributes include `TRANSFORMATION`, `SECTOR`, `ACCOUNTING_ENTRY`, `INDEX_TYPE` and `VALUATION`. WEO exposes its fiscal `VALUATION` as `accounting_basis` on request (decision 34).

### Error Patterns

| Condition | HTTP | Body |
|:----------|:-----|:-----|
| Unknown dataflow | 404 | `{ "statusCode": 404, "message": "Resource not found" }` |
| Bad dimension key (unknown code) | 200 | Empty dataset — `dataSets[0]` has no `series` key |
| No observations survive a requested range | 200 with a usable dataset | Check full history to distinguish `no_data_in_range` from `no_data` (decision 10) |
| Invalid SDMX path structure | 404 | `{ "statusCode": 404, "message": "Resource not found" }` |
| Empty data response body | 204 | Unusable data response. An empty selection still needs an SDMX dataset. |
| Catalog or data answer with no SDMX content, such as `{"errors":[…]}`, `null`, or a response whose `structures` is empty | 200 | An upstream failure, never an empty result: `dataflow_list_unavailable` or `data_unavailable`, retried (decision 30). A dataset that only lacks its `series` is the empty dataset above |
| Availability constraint without a `series_count` annotation | 200 | Establishes no coverage: `no_data` says coverage could not be checked (decision 14) |
| `attributes=` naming an id the structure lacks | 400 | JSON body, e.g. `'NOT_AN_ATTRIBUTE' attributeId cannot be found in dsd`; the request is repeated once without the list (decision 34) |
