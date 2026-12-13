/**
 * How a freshly created page opens.
 *
 * A page made with «+» is made to be written in, so its editor starts in Source rather than Reading: the title is the
 * document's first H1 and the point of a new page is to type it. Every other way into a page (the tree, a link, a
 * bookmark, a reload) still opens in Reading (PageEditor's default). The request travels in router state, exactly
 * like the welcome wizard's `startEditing`, so the address never says "edit".
 */
export interface PageOpenState {
  startEditing?: true;
  mode?: 'source' | 'live' | 'reading';
}

/** The router state for a page just created from the sidebar, the tree, a template or a copy. */
export function newPageOpenState(kind: string | undefined): PageOpenState | undefined {
  return kind === 'doc' ? { startEditing: true, mode: 'source' } : undefined;
}

/** Reads the router state PageContent/PageEditor understand, dropping anything hand-written in the address bar. */
export function parsePageOpenState(state: unknown): PageOpenState | null {
  if (!state || typeof state !== 'object') return null;
  const value = state as { startEditing?: unknown; mode?: unknown };
  const startEditing = value.startEditing === true;
  const mode = value.mode === 'source' || value.mode === 'live' || value.mode === 'reading' ? value.mode : undefined;
  if (!startEditing && !mode) return null;
  return { ...(startEditing ? { startEditing: true as const } : {}), ...(mode ? { mode } : {}) };
}
