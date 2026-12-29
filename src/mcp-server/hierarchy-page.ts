/** Schema and text projection for the selected-dimension hierarchy page. */

import { z } from '@cyanheads/mcp-ts-core';
import { requiresLiteralLabel } from '@/mcp-server/markdown-table.js';
import { hierarchySelector } from '@/services/imf-sdmx/imf-hierarchy.js';

export const hierarchyReference = z
  .object({
    id: z.string().describe('Hierarchy ID.'),
    agency_id: z.string().describe('Agency publishing the hierarchy.'),
    version: z.string().describe('Exact hierarchy version.'),
    name: z.string().nullable().describe('Hierarchy name, or null when no label is published.'),
  })
  .describe('One advertised IMF hierarchy version.');

export const hierarchyPage = z.object({
  reference: hierarchyReference.describe('Exact hierarchy behind the page.'),
  rows: z
    .array(
      z
        .object({
          id: z.string().describe('Code ID from the referenced codelist.'),
          definition: z
            .string()
            .optional()
            .describe(
              'Distinct English description of the code in this source codelist, when requested and available.',
            ),
          name: z
            .string()
            .nullable()
            .describe('Code label, or null when a label could not be resolved.'),
          codelist_ref: z
            .string()
            .describe(
              'Source codelist reference as agency:id(version); + marks an upstream version wildcard.',
            ),
          node: z
            .string()
            .describe(
              'Positional path of this occurrence in the hierarchy, unique within the selected version.',
            ),
          parent: z
            .string()
            .nullable()
            .describe(
              'Path of the parent occurrence, including when it falls outside this page. Null for roots.',
            ),
          depth: z.number().describe('Nesting depth, with roots at 0.'),
        })
        .describe('One occurrence in the selected hierarchy.'),
    )
    .describe('Occurrences in upstream depth-first order. A code can occur more than once.'),
  unfiltered_count: z
    .number()
    .describe('Total node occurrences before the optional codelist filter.'),
  matched_count: z.number().describe('Total node occurrences matching the filter, before paging.'),
  returned_count: z.number().describe('Occurrences in this page.'),
  offset: z.number().describe('Matching occurrences skipped before this page.'),
  next_offset: z.number().optional().describe('Offset of the next page, when one exists.'),
});

/** Render hierarchy identities and counts with complete parent paths. */
export function formatHierarchy(
  references: z.infer<typeof hierarchyReference>[] | null,
  page: z.infer<typeof hierarchyPage> | undefined,
  dimensionId: string,
): string[] {
  const lines = ['\n### Hierarchies'];
  if (references === null) lines.push('Hierarchy references unavailable.');
  else if (references.length === 0) lines.push('No hierarchies reference this codelist.');
  else if (references.some(({ name }) => requiresLiteralLabel(name)))
    lines.push(`\n\`\`\`json\n${JSON.stringify(references, null, 2)}\n\`\`\``);
  else
    for (const ref of references)
      lines.push(`- \`${hierarchySelector(ref)}\` — ${ref.name ?? 'null'}`);
  if (!page) return lines;

  const selector = hierarchySelector(page.reference);
  const literalPage =
    requiresLiteralLabel(page.reference.name) ||
    page.rows.some(
      ({ name, definition }) => definition !== undefined || requiresLiteralLabel(name),
    );
  lines.push(`\n#### ${selector}${literalPage ? '' : ` — ${page.reference.name ?? 'null'}`}`);
  lines.push(
    `${page.returned_count} returned from offset ${page.offset}; ${page.matched_count} matched; ${page.unfiltered_count} before filtering.`,
  );
  if (literalPage) {
    lines.push(`\n\`\`\`json\n${JSON.stringify(page, null, 2)}\n\`\`\``);
  } else {
    for (const row of page.rows) {
      lines.push(
        `- \`${row.id}\` — ${row.name ?? 'null'} · Codelist \`${row.codelist_ref}\` · Node \`${row.node}\` · Parent ${row.parent === null ? 'null' : `\`${row.parent}\``} · Depth ${row.depth}`,
      );
    }
  }
  if (page.next_offset !== undefined) {
    lines.push(
      `Continue with dimension_id="${dimensionId}", hierarchy_id="${selector}", and offset=${page.next_offset}. Keep any codelist_filter from this call.`,
    );
  } else if (page.rows.length === 0) {
    lines.push(
      page.matched_count > 0 ? 'Offset is past the end of matching nodes.' : 'No matching nodes.',
    );
  }
  return lines;
}
