import { useCallback } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { NewPageMode } from '@shared/newPageMode';
import { api } from '../api';

/**
 * How a freshly created page opens.
 *
 * By default a page opens in Reading and the person clicks Edit. The instance (env FOLIO_NEW_PAGE_MODE) and each space
 * (a space admin's "Default mode for new pages") can ask for Live edit or Source instead, for a page the person has
 * just made with «+» or from a template: it opens in that mode, focused, with the placeholder title selected so typing
 * replaces it. Every other way into a page (the tree, a link, a bookmark, a reload, a copy, the welcome wizard, a
 * page an agent made) is unaffected. The request travels in router state, exactly like the welcome wizard's
 * `startEditing`, so the address never says "edit".
 *
 * Based on #55 by Marek (@marekhanzlik), which made every new page open in Source.
 */
export interface PageOpenState {
  startEditing?: true;
  mode?: 'source' | 'live' | 'reading';
  /** Focus the editor with the title text selected (set only together with an editing mode). */
  selectTitle?: true;
}

/** The router state for a page just created with «+» or from a template, given the effective mode of its space. */
export function newPageOpenState(kind: string | undefined, mode: NewPageMode | undefined): PageOpenState | undefined {
  if (kind !== 'doc' || (mode !== 'live' && mode !== 'source')) return undefined;
  return { startEditing: true, mode, selectTitle: true };
}

/** Reads the router state PageContent/PageEditor understand, dropping anything hand-written in the address bar. */
export function parsePageOpenState(state: unknown): PageOpenState | null {
  if (!state || typeof state !== 'object') return null;
  const value = state as { startEditing?: unknown; mode?: unknown; selectTitle?: unknown };
  const startEditing = value.startEditing === true;
  const mode = value.mode === 'source' || value.mode === 'live' || value.mode === 'reading' ? value.mode : undefined;
  const selectTitle = value.selectTitle === true && (mode === 'source' || mode === 'live');
  if (!startEditing && !mode) return null;
  return { ...(startEditing ? { startEditing: true as const } : {}), ...(mode ? { mode } : {}), ...(selectTitle ? { selectTitle: true as const } : {}) };
}

/**
 * The effective "new page" mode of a space (its own override, else the instance default), as the server reports it in
 * `SpaceInfo.newPageMode`; Reading until the space list has arrived.
 */
export function useNewPageMode(space: string): NewPageMode {
  // `select` keeps a row of the tree from re-rendering on every refetch of the space list (it polls): only a change of this one value does.
  const { data } = useQuery({
    queryKey: ['spaces'],
    queryFn: api.listSpaces,
    select: (list) => list.spaces.find((s) => s.slug === space)?.newPageMode ?? 'reading',
  });
  return data ?? 'reading';
}

/** `(page) => router state` for a page the person just created with «+» or from a template in `space`. */
export function useNewPageOpenState(space: string): (kind: string | undefined) => PageOpenState | undefined {
  const mode = useNewPageMode(space);
  return useCallback((kind) => newPageOpenState(kind, mode), [mode]);
}
