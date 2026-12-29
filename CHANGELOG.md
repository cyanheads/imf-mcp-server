# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-12-29 · ⚠️ Breaking

Adds imf_get_lending_arrangements for IMF programs and undrawn amounts, indicator search across dataflows, coverage for one key, and code definitions. Period bounds now reach the portal and text observations return as published. imf_dataframe_query refuses json_serialize_plan and some histogram sources.

## [0.6.2](changelog/0.6.x/0.6.2.md) — 2026-12-15

imf_query_dataset returns publication and update dates, reads OBS_STATUS as well as STATUS, and pages missing series past 20. Discovery pages hold up to 1,000 dataflows or 5,250 codes. Responses without SDMX data fail instead of reading as empty.

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-12-10

IMF queries return complete selections with dimension code labels. Browse codelist hierarchies and use WEO edition and actuals metadata to interpret projections.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-11-12 · ⚠️ Breaking

Staged imf_query_dataset results carry a count-bounded preview, so a wide key like WEO *.*.A stages instead of failing; mixed-frequency results sort by the dates their periods span; availability end dates are inclusive; canvas errors are declared. imf_dataframe_query now refuses SQL that names a DuckDB metadata view as an alias.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-10-29

Publishes the imf-guide Agent Skill over MCP (skill://imf-guide/SKILL.md), turns DataCanvas on by default (CANVAS_PROVIDER_TYPE=none turns it off), stops startup with the variable named on an invalid IMF_REQUEST_TIMEOUT_MS or other bad setting, and moves to mcp-ts-core 0.13.18.

## [0.4.4](changelog/0.4.x/0.4.4.md) — 2026-10-16

imf_query_dataset names requested series that returned nothing, reports unrecovered attributes and classified upstream failures, adds reference periods, and settles within a 45-second call budget; limits above a page cap are served up to it; imf_dataframe_query escapes table cells.

## [0.4.3](changelog/0.4.x/0.4.3.md) — 2026-09-30

imf_query_dataset checks key codes against their codelists, adds last_n_observations for each series' latest values, and holds its response budget without DataCanvas.

## [0.4.2](changelog/0.4.x/0.4.2.md) — 2026-09-19

Tool argument rejections and errors now carry a reason and recovery hint a caller can branch on, a malformed canvas_id is rejected before any canvas lookup, and the framework dependency moves to mcp-ts-core ^0.13.6.

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-08-31

Discover dataflow descriptions and page codes with published IMF coverage.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-08-30

Opt-in DataCanvas table cleanup and bounded dataframe query responses.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-08-30

imf_query_dataset adds explicit DataCanvas staging and response-budgeted previews, with calendar-valid period bounds and preserved upstream error contracts

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-08-30 · ⚠️ Breaking

imf://database/{dataflow_id} now returns bounded codelist previews with continuation into imf_get_database, which pages one selected dimension and emits 2026 metadata cache hints

## [0.2.12](changelog/0.2.x/0.2.12.md) — 2026-08-25

Adopts mcp-ts-core 0.12.3 and the MCP SDK v2 wire — HTTP serves protocol revision 2026-07-28 alongside the 2025 era, tool arguments reject undeclared keys, and the advertised output schemas declare the error envelope

## [0.2.11](changelog/0.2.x/0.2.11.md) — 2026-08-06

imf_query_dataset recovers the unit a + key with no * suppresses upstream, via one bounded attributes-only probe request

## [0.2.10](changelog/0.2.x/0.2.10.md) — 2026-08-06

imf_query_dataset decodes dimension-group attributes, recovering unit on 59 dataflows including WEO and the regional REOs

## [0.2.9](changelog/0.2.x/0.2.9.md) — 2026-08-06

imf_query_dataset matches unit/scale/decimals against every id the portal spells them with, recovering values on NA_MAIN and SDG

## [0.2.8](changelog/0.2.x/0.2.8.md) — 2026-08-06

imf_list_databases pages results and shortens descriptions; imf_query_dataset keeps per-series unit/scale/decimals across structuredContent and content[], resolves DECIMALS_DISPLAYED as a coded attribute, and separates an empty dataflow from an uncovered code in no_data

## [0.2.7](changelog/0.2.x/0.2.7.md) — 2026-08-06

imf_query_dataset compares period bounds as date spans, distinguishes no_data from no_data_in_range, documents the * wildcard, and discloses the availability listing cap; imf_get_database no longer inherits a shared DSD's sibling description

## [0.2.6](changelog/0.2.x/0.2.6.md) — 2026-08-06

imf_get_database resolves codelists via enumeration URNs on IMF-authored dataflows, labels dimensions from the DSD concept scheme, and distinguishes a codelist_filter miss from an unresolved codelist

## [0.2.5](changelog/0.2.x/0.2.5.md) — 2026-08-06 · 🛡️ Security

Security fix for a dataflow-list URL leak in error responses; imf_dataframe_query surfaces DataCanvas truncation, translates missing-table recovery, and accepts WITH … SELECT; adopt @cyanheads/mcp-ts-core ^0.11.1 (TypeScript 7, raised optional-peer floors)

## [0.2.4](changelog/0.2.x/0.2.4.md) — 2026-07-11

imf_query_dataset rejects malformed and reversed start_period/end_period before the upstream call; docs/design.md error-code label corrections for key_dimension_mismatch and invalid_sql

## [0.2.3](changelog/0.2.x/0.2.3.md) — 2026-07-11

Adopt @cyanheads/mcp-ts-core ^0.10.14 with a bun install supply-chain guard; fix imf_get_database codelist resolution and dataflow identity for shared/_PUB IMF DSDs; drop stale hardcoded dataflow counts

## [0.2.2](changelog/0.2.x/0.2.2.md) — 2026-06-20

Adopt @cyanheads/mcp-ts-core ^0.10.9: DuckdbProvider.describe() binder fix, ctx.content media collector, sharper canvas SQL-gate classification; new check-dependency-specifiers devcheck step and plugin-manifest packaging checks

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-06-12

Adopt @cyanheads/mcp-ts-core ^0.10.6: enrichment block for imf_list_databases notice, denySystemCatalogs on canvas queries, explicit name/title identity; MCPB bundle cleaner and packaging guards

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-06-10

imf_query_dataset: server-side period filtering, null-padding removal, no_data availability enrichment; imf_get_database: codelist_filter param; description fixes

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-06-06

Three tool fixes: SQL validation order, scale '0' suppression, empty-filter notice in structuredContent

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-06

Public hosted endpoint — server.json remotes, README hosted link and client config

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-05

IMF source attribution in data-returning tool output — both structuredContent and format() now carry a source field per IMF data terms

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-06-05 · 🛡️ Security

Initial public release — 5 tools + 1 resource over IMF SDMX 3.0, DataCanvas SQL analytics, and security hardening to prevent URL leakage in error messages
