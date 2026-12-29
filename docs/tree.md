# imf-mcp-server - Directory Structure

Generated on: 2026-12-29 17:45:56

```text
imf-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── imf-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   ├── cache-hints.ts
│   │   ├── canvas-default.ts
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       └── index.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── imf-database.resource.ts
│   │   │       └── index.ts
│   │   ├── tools/
│   │   │   └── definitions/
│   │   │       ├── imf-dataframe-describe.tool.ts
│   │   │       ├── imf-dataframe-drop.tool.ts
│   │   │       ├── imf-dataframe-query.tool.ts
│   │   │       ├── imf-get-database.tool.ts
│   │   │       ├── imf-get-lending-arrangements.tool.ts
│   │   │       ├── imf-list-databases.tool.ts
│   │   │       ├── imf-query-dataset.tool.ts
│   │   │       └── index.ts
│   │   ├── codelist-page.ts
│   │   ├── count-limit.ts
│   │   ├── dataset-key.ts
│   │   ├── hierarchy-page.ts
│   │   ├── indicator-search.ts
│   │   ├── markdown-table.ts
│   │   ├── missing-series.ts
│   │   ├── optional-input.ts
│   │   └── series-code-labels.ts
│   ├── services/
│   │   ├── canvas/
│   │   │   └── canvas-accessor.ts
│   │   ├── imf-finance/
│   │   │   ├── arrangement.ts
│   │   │   ├── imf-finance-service.ts
│   │   │   ├── lending-report.ts
│   │   │   └── members.ts
│   │   └── imf-sdmx/
│   │       ├── country-codes.ts
│   │       ├── imf-hierarchy.ts
│   │       ├── imf-sdmx-service.ts
│   │       ├── indicator-index.ts
│   │       ├── observation-measures.ts
│   │       ├── release-metadata.ts
│   │       ├── structure-reference.ts
│   │       ├── time-period.ts
│   │       ├── types.ts
│   │       └── weo-attributes.ts
│   └── index.ts
├── tests/
│   ├── helpers/
│   │   ├── errors.ts
│   │   ├── imf-upstream.ts
│   │   └── markdown-table.ts
│   ├── mcp-server/
│   │   ├── count-limit.test.ts
│   │   ├── missing-series.test.ts
│   │   └── optional-input.test.ts
│   ├── prompts/
│   ├── resources/
│   │   └── imf-database.resource.test.ts
│   ├── scripts/
│   │   └── bundle-agent-docs.test.ts
│   ├── services/
│   │   └── imf-sdmx/
│   │       ├── imf-sdmx-service.test.ts
│   │       ├── release-metadata.test.ts
│   │       ├── time-period.test.ts
│   │       └── weo-attributes.test.ts
│   ├── tools/
│   │   ├── discovery-filter.test.ts
│   │   ├── imf-country-notes.test.ts
│   │   ├── imf-dataframe-describe.tool.test.ts
│   │   ├── imf-dataframe-drop.registry.test.ts
│   │   ├── imf-dataframe-drop.tool.test.ts
│   │   ├── imf-dataframe-query.tool.test.ts
│   │   ├── imf-get-database.tool.test.ts
│   │   ├── imf-get-lending-arrangements.tool.test.ts
│   │   ├── imf-hierarchy.test.ts
│   │   ├── imf-list-databases.tool.test.ts
│   │   ├── imf-observations.test.ts
│   │   ├── imf-query-dataset.tool.test.ts
│   │   ├── imf-weo-metadata.test.ts
│   │   └── indicator-discovery.test.ts
│   ├── cache-hints.test.ts
│   ├── markdown-table.test.ts
│   └── startup.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
