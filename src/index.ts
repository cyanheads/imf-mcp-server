#!/usr/bin/env node
/**
 * @fileoverview imf-mcp-server MCP server entry point.
 * @module index
 */

// Must stay the first import: it defaults DataCanvas on before any tool module loads.
import './config/canvas-default.js';
import { createApp } from '@cyanheads/mcp-ts-core';
import { IMF_METADATA_CACHE_HINTS } from './config/cache-hints.js';
import { getServerConfig } from './config/server-config.js';
import { allPromptDefinitions } from './mcp-server/prompts/definitions/index.js';
import { allResourceDefinitions } from './mcp-server/resources/definitions/index.js';
import { allToolDefinitions } from './mcp-server/tools/definitions/index.js';
import { setCanvas } from './services/canvas/canvas-accessor.js';
import { initImfSdmxService } from './services/imf-sdmx/imf-sdmx-service.js';

await createApp({
  name: 'imf-mcp-server',
  title: 'imf-mcp-server',
  /**
   * Tools can combine several requests in one call. None uses
   * `ctx.requestInput`, so no session needs to survive the call. Declaring this
   * in source rather than leaving it to `MCP_SESSION_MODE` keeps a deployment
   * that forgets the variable on the posture the surface was built for; a
   * deployment that does set it to a meaningful value still wins.
   */
  sessionMode: 'stateless',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  cacheHints: IMF_METADATA_CACHE_HINTS,
  tools: allToolDefinitions,
  resources: allResourceDefinitions,
  prompts: allPromptDefinitions,
  skills: 'skills',
  instructions:
    'IMF SDMX 3.0 macroeconomic data and IMF Financial Data. Keyless — no API key required.\n' +
    'Workflow: imf_list_databases → imf_get_database → imf_query_dataset. Use indicator_filter for indicator names, filter for dataflow names and key to scope availability. For lending commitments use imf_get_lending_arrangements directly. Use FA for outstanding credit series.\n' +
    'Economy codes depend on the dimension: COUNTRY, COUNTERPART_COUNTRY and JURISDICTION take ISO 3-letter codes (USA, GBR, DEU — not US, GB, DE), while REF_AREA and COUNTERPART_AREA (NA_MAIN, SDG) take 2-letter codes (US, GB, DE).\n' +
    'With DataCanvas on (the default; CANVAS_PROVIDER_TYPE=none turns it off), large multi-country queries spill to it and return a preview (the first 20 series, at most 100 observations), and imf_query_dataset output_mode="canvas" explicitly stages smaller results. For any staged result, call imf_dataframe_describe before imf_dataframe_query; when enabled, imf_dataframe_drop removes one completed table. Without DataCanvas, or at its canvas cap on an auto-mode call without canvas_id, all selected observations return inline. Use the staged code-label table to name dimension codes in SQL. The WEO edition date and per-series latest actual period identify the forecast boundary where published.\n' +
    'Key legacy note: the IFS monolithic database is decomposed — use CPI, ER, IL, MFS_* instead.',
  setup(core) {
    const cfg = getServerConfig();
    initImfSdmxService(core.config, core.storage, cfg.baseUrl, cfg.requestTimeoutMs);
    setCanvas(core.canvas);
  },
});
