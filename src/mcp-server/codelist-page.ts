/**
 * @fileoverview Shared bounded projection for IMF dimension codelists, and the
 * every-word text matcher behind both `codelist_filter` and the dataflow
 * catalog's `filter`.
 * @module mcp-server/codelist-page
 */

import type { CodelistEntry } from '@/services/imf-sdmx/types.js';

/** Default number of codelist entries returned per dimension or selected page. */
export const CODELIST_PREVIEW_LIMIT = 50;

/**
 * Most codes, or hierarchy nodes, one selected-dimension page returns. It holds
 * the longest codelist a catalog dimension uses whole (`SDG` `CUST_BREAKDOWN`,
 * 5,001 codes on 2026-12-15). Optional definitions can add substantial text.
 */
export const MAX_CODELIST_PAGE_LIMIT = 5_250;

export interface CodelistPage {
  codelist: Pick<CodelistEntry, 'id' | 'name' | 'definition'>[];
  codelist_truncated: boolean;
  matched_count: number;
  next_offset?: number;
  offset: number;
  returned_count: number;
  unfiltered_count: number;
}

interface SearchEntry {
  description?: string;
  id: string;
  name: string | null;
  nameIsFallback?: true;
}

function spellings(text: string) {
  const literal = text.toLowerCase();
  const folded = literal
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"');
  const prose = folded.replace(/(?<=\p{L})\p{Pd}(?=\p{L})/gu, '');
  return { literal, folded, prose };
}

/** Every token can match a different field. Keep literal substrings alongside spelling variants. */
export function createFilterMatcher(filter: string) {
  const filterLower = filter.toLowerCase();
  const words = filterLower.split(/[\s,]+/).filter(Boolean);
  const tokens = (words.length > 0 ? [...new Set(words)] : [filterLower]).map(spellings);
  return (entry: SearchEntry) => {
    const id = spellings(entry.id);
    const labels = [entry.nameIsFallback ? null : entry.name, entry.description].flatMap((value) =>
      value ? [spellings(value)] : [],
    );
    return tokens.every(
      ({ literal, folded, prose }) =>
        id.literal.includes(literal) ||
        (folded !== '' && id.folded.includes(folded)) ||
        labels.some(
          (label) =>
            label.literal.includes(literal) ||
            (folded !== '' && label.folded.includes(folded)) ||
            (prose !== '' && label.prose.includes(prose)),
        ),
    );
  };
}

/** Filter, then slice, one complete in-memory codelist without another upstream request. */
export function projectCodelist(
  entries: readonly CodelistEntry[],
  options: { filter?: string; limit?: number; offset?: number; includeDefinitions?: boolean } = {},
): CodelistPage {
  const page = projectCodeRows(entries, options);
  return {
    ...page,
    codelist: page.codelist.map(({ id, name, definition }) => ({
      id,
      name,
      ...(options.includeDefinitions && definition ? { definition } : {}),
    })),
  };
}

/** Apply dimension filter and page controls to code rows, preserving additional fields. */
export function projectCodeRows<Entry extends { id: string; name: string | null }>(
  entries: readonly Entry[],
  options: { filter?: string; limit?: number; offset?: number },
) {
  const offset = options.offset ?? 0;
  const limit = options.limit ?? CODELIST_PREVIEW_LIMIT;
  const matchesFilter = options.filter ? createFilterMatcher(options.filter) : undefined;
  const matches = matchesFilter ? entries.filter(matchesFilter) : [...entries];
  const codelist = matches.slice(offset, offset + limit);
  const nextOffset = offset + codelist.length;

  return {
    codelist,
    codelist_truncated: codelist.length < matches.length,
    matched_count: matches.length,
    ...(nextOffset < matches.length ? { next_offset: nextOffset } : {}),
    offset,
    returned_count: codelist.length,
    unfiltered_count: entries.length,
  };
}
