<div align="center">
  <h1>@cyanheads/imf-mcp-server</h1>
  <p><b>Query IMF lending arrangements and 100+ SDMX 3.0 dataflows across 190 countries, including WEO projections, BOP, CPI, exchange rates and national accounts. STDIO or Streamable HTTP.</b>
  <div>7 Tools • 1 Resource • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.7.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/imf-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/imf-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/imf-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0%2B-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/imf-mcp-server/releases/latest/download/imf-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22imf-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fimf-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://imf.caseyjhand.com/mcp](https://imf.caseyjhand.com/mcp)

</div>

---

## Overview

Search IMF indicators across 100+ dataflows covering 190 countries. Check which series a country publishes, query observations and projections, or join results in SQL. For IMF programs, look up active lending commitments or a member’s full arrangement history. No API key required.

### Tools

| Tool | Description |
|:-----|:------------|
| `imf_list_databases` | Search the catalog by dataflow or published indicator |
| `imf_get_database` | Look up dimension codes, definitions, hierarchies and coverage for a key |
| `imf_query_dataset` | Query a dataflow by dimension key over a time range |
| `imf_get_lending_arrangements` | Read active IMF commitments or one member’s lending history |
| `imf_dataframe_describe` | List DataCanvas tables and columns staged by `imf_query_dataset` |
| `imf_dataframe_query` | Run a read-only SQL SELECT across staged DataCanvas tables |
| `imf_dataframe_drop` | Remove one staged table or view; disabled by default |

### Resources

| Resource | Description |
|:---|:---|
| `imf://database/{dataflow_id}` | Discovery metadata for one dataflow: dimensions, codelist previews, and `key_format` |

### Skill

| Skill | Description |
|:------|:------------|
| [`imf-guide`](./skills/imf-guide/SKILL.md) | Routing a macro question to the dataflow that holds it, and reading results without mixing projections, group aggregates, or currency units. Served over MCP at `skill://imf-guide/SKILL.md` |

## Capability reference

### `imf_list_databases` <sub>tool</sub>

- `filter` searches the dataflow ID, name and description. `indicator_filter` searches indicator IDs and names. Combine them to require both. Vintage snapshots such as `WEO_2025_OCT_VINTAGE` require `include_vintages=true`.
- Each word must match. Filters split on whitespace and commas, fold case, accents and curly quotes, and also match hyphenated words in labels and descriptions without the hyphen.
- Try `{"indicator_filter":"remittances"}`. Each match identifies `indicator_dimension` and previews up to five codes. For the full published list, pass that dimension as `dimension_id` to `imf_get_database` with `available_only=true` and the same words in `codelist_filter`. If `indicator_verified` is false, coverage is unknown and the published count is absent. Use `filter` for flows without an indicator dimension, including CPI.
- Paged with `limit` (default 50) and `offset`; a page holds at most 1,000, and a larger `limit` returns 1,000 and echoes `requested_limit`/`applied_limit`. `total_count` and `returned_count` report the match and page sizes. Entries are ordered by ID, agency and version across cache refreshes.
- Descriptions are cut to 200 characters; `imf_get_database` returns the full text

---

### `imf_get_database` <sub>tool</sub>

- Resolves terms to SDMX dimension codes (economies are ISO 3-letter in a `COUNTRY` dimension, `USA` not `US`, and 2-letter in a `REF_AREA` one, as in `NA_MAIN` and `SDG`) and returns `key_format`, the dot-separated dimension order `imf_query_dataset` requires
- Codelist previews hold 50 entries; set `dimension_id` to page one dimension with `limit`/`offset` (at most 5,250 per page, `next_offset` names the rest), and `codelist_filter` to keep codes whose ID or name contains every word
- `available_only=true` limits codes to published series and reports the series count and inclusive coverage dates. Supplying a `key` turns this on for that selection. For example, `{"dataflow_id":"BOP","key":"EGY.*.*.*.Q"}` shows Egypt’s quarterly coverage. Codes listed under different dimensions may still have no series together. The server resolves `agency_id` and `version` when omitted.
- With `dimension_id`, set `include_definitions=true` for full English definitions where they differ from the name. The same option applies to hierarchy nodes. Filters still search only IDs and names.
- With `dimension_id`, use `hierarchies` to discover membership and presentation trees. Pass a returned hierarchy reference as `hierarchy_id` and page its nodes with `limit` and `offset`, at most 5,250 per page.

---

### `imf_query_dataset` <sub>tool</sub>

- Use a dot-separated key in DSD order. `+` combines codes at one position and `*` matches all codes there. Codes and `dataflow_id` are case-insensitive.
- `start_period` and `end_period` include any overlapping period. Use `YYYY`, `YYYY-SN`, `YYYY-QN`, `YYYY-MM`, `YYYY-MNN`, `YYYY-Wnn` (ISO Monday through Sunday) or `YYYY-MM-DD`. `last_n_observations` keeps the last N observations per series inside the window, for any positive integer N.
- Joined whole keys that form an exact grid can be queried together. Send sparse combinations as separate calls. A country code in the wrong ISO form suggests its counterpart when the dimension lists it: `US` → `USA` on `COUNTRY`, `USA` → `US` on `REF_AREA`. Invalid economy and group codes can also suggest IMF counterparts such as `G119` for the G7.
- Results include statuses, reference periods where published, series attributes and `code_labels`. Numeric `value` is in base units, including USD for `AI_HUB_AI_INVESTMENT`. A text observation has `value: null` and `text_value`. `additional_measures` preserves other measures by ID, as JSON text in the staged column.
- `publication_date` and `update_date` identify the release where published and are also staged columns. WEO adds each series’ last actual period, base year, country update date and `general_government_coverage` where available. Check coverage before comparing debt ratios.
- Set `include_methodology_notes=true` for the dataset note, WEO series notes and methodology fields, or `country_methodology_notes` on QNEA and ANEA. Country notes appear once per selected country, including for staged results.
- Large results stage automatically with DataCanvas. `output_mode: "canvas"` forces staging. The preview covers the first 20 series and up to 100 observations. `table_name` holds all observations and `codes_table_name` identifies their label lookup. Without DataCanvas, or at capacity on an automatic call without `canvas_id`, the full selection returns inline.
- Key and range errors are `invalid_key_code` (with the nearest valid codes), `wildcard_in_code_list`, `key_too_long`, `no_data`, and `no_data_in_range`; a `+` key that partly returns lists the rest in `missing_series` (20 by default; `missing_series_limit` up to 5,000 and `missing_series_offset` page it, and `missing_series_next_offset` names the next page). If history could not be checked, a missing series has reason `not_checked`. Canvas errors are `canvas_not_found` (an expired `canvas_id`: omit it to stage onto a fresh canvas) and `canvas_capacity_exhausted` (`output_mode: "canvas"` at the canvas cap, retryable). Upstream failures are `data_unavailable` (a 5xx, an unreachable portal, or a 200 answer without SDMX data) and `rate_limited`, both retryable within a 45-second call budget.

---

### `imf_get_lending_arrangements` <sub>tool</sub>

- Omit `country` for all active commitments or pass a member code such as `ARG` for its history. Optional `as_of` accepts `YYYY-MM-DD`. Read the month-end in the answer. For example, `2026-12-15` selects November 30.
- Amounts are in SDRs. Active rows report undrawn balances and repeat the member’s outstanding credit for that account. Count that balance once per member and account. History rows report amounts drawn and outstanding by arrangement. Supplements belong to their parent and are excluded from `count`.
- The server caches each report for 24 hours. For outstanding credit over time, query the `FA` dataflow.

---

### `imf_dataframe_describe` <sub>tool</sub>

- Lists every staged table with row count and column names and DuckDB types as the engine spells them (`DECIMAL(10,2)`, `INTEGER[]`)
- Requires `canvas_id` from an `imf_query_dataset` call that returned `staged: true`; call it before `imf_dataframe_query`
- Not listed when `CANVAS_PROVIDER_TYPE=none`, like the other dataframe tools

---

### `imf_dataframe_query` <sub>tool</sub>

- One read-only SQL `SELECT` per call; a leading `WITH … SELECT` is accepted, DML and DDL are rejected
- `row_count` is the number of rows returned. `truncated: true` means the canvas row limit (default 10,000) omitted rows. Page with a stable `ORDER BY` and `LIMIT`/`OFFSET`. Full cell values are available on both output surfaces.
- Give columns distinct aliases if generated names collide. `json_serialize_plan` is unavailable. For `histogram` and `histogram_values`, use the staged table name directly or a string such as `'main.t'`. Pass catalog-qualified names as identifiers.
- Not listed when `CANVAS_PROVIDER_TYPE=none`

---

### `imf_dataframe_drop` <sub>tool</sub>

- Removes one named table or view from a canvas; requires the exact name from `imf_dataframe_describe`
- A repeated or absent drop returns `dropped: false` rather than an error
- Disabled by default; set `IMF_ENABLE_DATAFRAME_DROP=true` (DataCanvas must not be `none`) to register it

---

### `imf://database/{dataflow_id}` <sub>resource</sub>

- Every dimension with up to 50 codelist entries, plus counts, `key_format`, name, and description
- `dataflow_id` comes from `imf_list_databases`; `continuation` metadata points to `imf_get_database` for codelists beyond the preview

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

IMF-specific:

- Keyless access to the public IMF SDMX portal and IMF Financial Data
- Typed SDMX 3.0 client that validates the key's dimension count against the DSD before each query
- Dataflow catalog and availability constraints cached in-session
- DuckDB-backed DataCanvas spill for large multi-country or long time-range results

Agent-friendly output:

- Codelist entries carry both the machine code and the human-readable label
- `key_format` in every dataflow response states the dimension order
- Observations carry each dataflow's `status` flags (e.g. `T`, `C`, `NA`) for data-quality caveats
- `staged` and `truncated` are reported separately, and staged results carry `canvas_id`, `table_name`, and retrieval guidance

## Getting started

### Public Hosted Instance

A public instance is available at `https://imf.caseyjhand.com/mcp` — no installation required. Point any MCP client at it via Streamable HTTP:

```json
{
  "mcpServers": {
    "imf-mcp-server": {
      "type": "streamable-http",
      "url": "https://imf.caseyjhand.com/mcp"
    }
  }
}
```

### Self-Hosted / Local

No API key required. Add the following to your MCP client configuration file.

```json
{
  "mcpServers": {
    "imf-mcp-server": {
      "type": "stdio",
      "command": "bunx",
      "args": ["@cyanheads/imf-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with npx (no Bun required):

```json
{
  "mcpServers": {
    "imf-mcp-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@cyanheads/imf-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio",
        "MCP_LOG_LEVEL": "info"
      }
    }
  }
}
```

Or with Docker:

```json
{
  "mcpServers": {
    "imf-mcp-server": {
      "type": "stdio",
      "command": "docker",
      "args": [
        "run", "-i", "--rm",
        "-e", "MCP_TRANSPORT_TYPE=stdio",
        "ghcr.io/cyanheads/imf-mcp-server:latest"
      ]
    }
  }
}
```

DataCanvas is on by default, so large result sets spill to tables the dataframe tools query with SQL; add `CANVAS_PROVIDER_TYPE=none` to the `env` block to turn it off. Add `IMF_ENABLE_DATAFRAME_DROP=true` only when agents should be able to remove staged tables.

For Streamable HTTP, set the transport and start the server:

```sh
MCP_TRANSPORT_TYPE=http MCP_HTTP_PORT=3010 bun run start:http
# Server listens at http://localhost:3010/mcp
```

### Prerequisites

- [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).
- No API key required.

### Installation

1. **Clone the repository:**

```sh
git clone https://github.com/cyanheads/imf-mcp-server.git
```

2. **Navigate into the directory:**

```sh
cd imf-mcp-server
```

3. **Install dependencies:**

```sh
bun install
```

4. **Configure environment:**

```sh
cp .env.example .env
# edit .env as needed — no required vars for basic use
```

## Configuration

| Variable | Description | Default |
|:---------|:------------|:--------|
| `CANVAS_PROVIDER_TYPE` | DataCanvas spill and the dataframe tools. `none` disables both. | `duckdb` |
| `IMF_ENABLE_DATAFRAME_DROP` | Register `imf_dataframe_drop`. | `false` |
| `IMF_CLAMP_LIMITS` | Reduce a count input above its cap to the cap and say so. `false` rejects it and advertises the cap as the schema maximum. | `true` |
| `IMF_BASE_URL` | IMF SDMX 3.0 base URL. Lending reports use `www.imf.org` independently. | `https://api.imf.org/external/sdmx/3.0` |
| `IMF_REQUEST_TIMEOUT_MS` | Per-request timeout in milliseconds (integer, 1–2147483647). | `30000` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for HTTP server. | `3010` |
| `MCP_SESSION_MODE` | HTTP session handling: `stateful`, `stateless`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424). | `info` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports are off by default. Set `MCP_USAGE_REPORTING=true` to enable them. Any nonempty `DO_NOT_TRACK` value other than `0`, `false`, `no`, or `off` keeps reports off.

When enabled, the server sends tool-call counts, failure types, latency, server and runtime versions, OS, and CPU architecture to `https://telemetry.cyanheads.com/v1/reports` daily and at shutdown. Reports identify the installation by a keyed hash of a random ID and exclude argument values, results, error messages, environment values, and hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

- **Build and run:**

  ```sh
  bun run rebuild

  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker build -t imf-mcp-server .
docker run --rm -p 3010:3010 imf-mcp-server
```

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/imf-mcp-server`. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:-----|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools/resources and inits services. |
| `src/config/server-config.ts` | Server-specific env var parsing and validation with Zod. |
| `src/config/canvas-default.ts` | Defaults `CANVAS_PROVIDER_TYPE` to `duckdb`; the entry point's first import. |
| `src/mcp-server/tools/definitions/` | Tool definitions (`*.tool.ts`). |
| `src/mcp-server/resources/definitions/` | Resource definitions (`*.resource.ts`). |
| `src/services/canvas/` | DataCanvas accessor — wraps the framework canvas instance. |
| `src/services/imf-sdmx/` | IMF SDMX 3.0 API client — dataflow catalog, DSD fetching, data queries. |
| `src/services/imf-finance/` | Lending reports, member codes and SDR conversion. |
| `skills/` | The published `imf-guide` agent skill, served over MCP and shipped to plugin installs and the `.mcpb` bundle. |
| `tests/` | Unit and integration tests mirroring `src/`. |
| `docs/` | Design notes and directory tree. |

## Development guide

See [`CLAUDE.md`/`AGENTS.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools and resources via the barrels in `src/mcp-server/*/definitions/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Data source

Data comes from the [IMF data portal](https://data.imf.org/) and [IMF Financial Data](https://www.imf.org/external/np/fin/tad/extarr1.aspx). Cite the IMF, the dataset or report, and the source link when reusing results. `imf_get_database`, `imf_query_dataset` and `imf_get_lending_arrangements` return the attribution in `source`, and lending reports give their link in `source_url`. See the [IMF Copyright and Terms of Use](https://www.imf.org/en/about/copyright-and-terms).

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
