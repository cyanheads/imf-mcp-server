/**
 * @fileoverview Resolve SDMX structure references against concrete versions in portal responses.
 * @module services/imf-sdmx/structure-reference
 */

/** Preserve paragraph breaks and punctuation, omitting boilerplate definitions. */
export function codeDefinition(description: string | undefined, label: string | undefined) {
  return description?.trim() && description.trim() !== label?.trim()
    ? { definition: description }
    : {};
}

/** Keep the wildcard until a concrete version can be selected. */
export function structureReference(
  urn: string | undefined,
  kind: 'DataStructure' | 'Codelist' | 'Concept',
) {
  if (!urn) return;
  const [, type, agencyId, id, version, conceptId] =
    /([A-Za-z]+)=([^:]+):([^(]+)\(([^)]+)\)(?:\.(.+))?$/.exec(urn) ?? [];
  if (type !== kind || !agencyId || !id || !version) return;
  return { agencyId, id, version, conceptId };
}

const versionOrder = new Intl.Collator('en', { numeric: true });

/** Exact references pin a version. A 10.0+.0 reference admits later 10.x releases only. */
export function resolveVersion<T extends { version: string }>(
  items: readonly T[] | undefined,
  requested: string,
): T | undefined {
  if (!requested.includes('+')) return items?.find((item) => item.version === requested);
  const components = requested.split('.');
  const fixed = components.slice(
    0,
    components.findIndex((part) => part.includes('+')),
  );
  const minimum = requested.replaceAll('+', '');
  let latest: T | undefined;
  for (const item of items ?? []) {
    const parts = item.version.split('.');
    if (!fixed.every((part, i) => parts[i] === part)) continue;
    if (versionOrder.compare(item.version, minimum) < 0) continue;
    if (!latest || versionOrder.compare(item.version, latest.version) > 0) latest = item;
  }
  return latest;
}

/** Flow-specific spellings precede shared codelists. Some publish the concept ID. */
export function conventionKeys(dsd: string, dimension: string, conceptId?: string) {
  const core = dsd.replace(/^DSD_/, '');
  const names = new Set([dimension, ...(conceptId ? [conceptId] : [])]);
  const keys: string[] = [];
  for (const prefix of new Set([core, core.replace(/_PUB$/i, ''), ''])) {
    for (const name of names) {
      const base = prefix ? `CL_${prefix}_${name}` : `CL_${name}`;
      keys.push(base, `${base}_PUB`);
    }
  }
  return keys;
}
