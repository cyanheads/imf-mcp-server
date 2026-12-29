/** IMF SDMX hierarchy normalization, including mixed-codelist occurrences. */

import { z } from '@cyanheads/mcp-ts-core';
import { codeDefinition, resolveVersion } from './structure-reference.js';
import type { ArtefactRef } from './types.js';

const identity = z.object({
  id: z.string().min(1),
  agencyID: z.string().min(1),
  version: z.string().min(1),
});

const labels = z.object({
  name: z.string().optional(),
  names: z.record(z.string(), z.string()).optional(),
});
const hierarchy = identity.extend(labels.shape);
const hierarchyTree = hierarchy.extend({ hierarchicalCodes: z.array(z.unknown()) });
const codelist = identity.extend({
  codes: z
    .array(
      labels.extend({
        id: z.string().min(1),
        descriptions: z.object({ en: z.string().optional() }).optional(),
      }),
    )
    .optional(),
});

const parentEnvelope = z.object({
  data: z.object({ codelists: z.array(identity), hierarchies: z.array(hierarchy).optional() }),
});

const treeEnvelope = z.object({
  data: z.object({
    codelists: z.array(codelist).optional(),
    hierarchies: z.array(z.unknown()).optional(),
  }),
});

const node = z.object({
  code: z.string(),
  hierarchicalCodes: z.array(z.unknown()).optional(),
});

const codeUrn = /^urn:sdmx:org\.sdmx\.infomodel\.codelist\.Code=([^:]+):([^(]+)\(([^)]+)\)\.(.+)$/u;

/** Selects a particular hierarchy version using the same spelling in discovery and pagination. */
export function hierarchySelector(ref: { agency_id: string; id: string; version: string }) {
  return `${ref.agency_id}:${ref.id}(${ref.version})`;
}

function reference(h: z.infer<typeof hierarchy>) {
  return {
    id: h.id,
    agency_id: h.agencyID,
    version: h.version,
    name: h.names?.en ?? h.name ?? null,
  };
}

function matches(ref: ArtefactRef, item: z.infer<typeof identity>) {
  return item.id === ref.id && item.agencyID === ref.agencyId && item.version === ref.version;
}

/** Read hierarchy references only when the response confirms the requested codelist. */
export function normalizeHierarchyParents(raw: unknown, ref: ArtefactRef) {
  const { data } = parentEnvelope.parse(raw);
  if (!data.codelists.some((item) => matches(ref, item))) {
    throw new Error('Hierarchy discovery did not return the requested codelist');
  }
  const references = new Map<string, ReturnType<typeof reference>>();
  for (const item of data.hierarchies ?? []) {
    const info = reference(item);
    if (info.agency_id === 'IMF.RES' && info.id === 'TEST_HIERARCHY') continue;
    references.set(hierarchySelector(info), info);
  }
  return [...references].sort(([a], [b]) => (a < b ? -1 : Number(a > b))).map(([, info]) => info);
}

/** One occurrence within an IMF hierarchy version. */
export interface HierarchyRow {
  codelist_ref: string;
  definition?: string;
  depth: number;
  id: string;
  name: string | null;
  node: string;
  parent: string | null;
}

/** Preserve preorder and repeated occurrences. Positional paths identify nodes within this version. */
export function normalizeHierarchy(raw: unknown, ref: ArtefactRef) {
  const { data } = treeEnvelope.parse(raw);
  const selected = data.hierarchies?.find((item) => matches(ref, identity.parse(item)));
  if (!selected) throw new Error('Hierarchy response did not contain the requested version');
  const tree = hierarchyTree.parse(selected);

  const lists = new Map<
    string,
    Array<{ version: string; codes: Map<string, { name: string | null; definition?: string }> }>
  >();
  for (const item of data.codelists ?? []) {
    const key = `${item.agencyID}:${item.id}`;
    const versions = lists.get(key) ?? [];
    versions.push({
      version: item.version,
      codes: new Map(
        item.codes?.map((code) => {
          const label = code.names?.en ?? code.name;
          return [
            code.id,
            { name: label ?? null, ...codeDefinition(code.descriptions?.en, label) },
          ];
        }),
      ),
    });
    lists.set(key, versions);
  }

  const rows: HierarchyRow[] = [];
  const walk = (nodes: unknown[], parent: string | null, depth: number) => {
    for (const [index, value] of nodes.entries()) {
      const item = node.parse(value);
      const [, agency, codelistId, version, code] = codeUrn.exec(item.code) ?? [];
      if (!agency || !codelistId || !version || !code)
        throw new Error('Invalid hierarchy Code URN');
      const key = `${agency}:${codelistId}`;
      const versions = lists.get(key);
      const resolved = resolveVersion(versions, version);
      const path = parent === null ? String(index) : `${parent}.${index}`;
      rows.push({
        id: code,
        ...(resolved?.codes.get(code) ?? { name: null }),
        codelist_ref: `${key}(${version})`,
        node: path,
        parent,
        depth,
      });
      if (item.hierarchicalCodes) walk(item.hierarchicalCodes, path, depth + 1);
    }
  };
  walk(tree.hierarchicalCodes, null, 0);
  return { reference: reference(tree), rows };
}
