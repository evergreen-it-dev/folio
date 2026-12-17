/**
 * Ranking pages for a `[[` query and for the link popover: fuzzy match on the
 * title, then on the path. No editor library, so the table cell's link popover
 * can use it; the completion source stays in `wikilink.ts`.
 */
import { fuzzyScore } from './fuzzy';
import type { PageEntry } from './page-index';

/** Matching the path too makes "arch/data" work, but never outranks a title hit. */
const PATH_PENALTY = 25;

export interface RankedPage extends PageEntry {
  score: number;
}

export function rankPages(query: string, entries: readonly PageEntry[], limit = 30): RankedPage[] {
  const ranked: RankedPage[] = [];
  for (const entry of entries) {
    const byTitle = fuzzyScore(query, entry.title);
    const byPath = byTitle === null ? fuzzyScore(query, entry.path) : null;
    const score = byTitle ?? (byPath === null ? null : byPath - PATH_PENALTY);
    if (score !== null) ranked.push({ ...entry, score });
  }
  ranked.sort(
    (a, b) => b.score - a.score || a.title.length - b.title.length || a.title.localeCompare(b.title),
  );
  return ranked.slice(0, limit);
}
