import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { pages } from '@microsoft/teams-js';
import { useTranslation } from 'react-i18next';
import type { SearchHit } from '@shared/contracts';
import { api } from '../api';
import { AuthProvider } from '../auth/AuthProvider';
import { TeamsGate } from './TeamsGate';
import { readLastSpace, rememberLastSpace } from '../lastSpace';

/** Kinds a tab can show: the editor and the board. */
const TAB_KINDS = new Set(['doc', 'board']);
/** A filter-only query lists matching pages, most recently changed first (server/search.ts). */
const KIND_FILTER = 'kind:doc,board';

/** `/teams/config` — the tab's configuration page inside Teams' "add a tab" dialog. */
export function TeamsConfig() {
  return (
    <TeamsGate fallbackHref="/">
      <AuthProvider>
        <ConfigPicker />
      </AuthProvider>
    </TeamsGate>
  );
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return v;
}

function ConfigPicker() {
  const { t } = useTranslation('app');
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.listSpaces });
  const [space, setSpace] = useState('');
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState<SearchHit | null>(null);
  const term = useDebounced(q.trim(), 250);

  // Start in the space last picked here (Teams keeps its own storage partition), else the first non-empty one.
  useEffect(() => {
    const list = spaces.data?.spaces;
    if (space || !list?.length) return;
    const last = readLastSpace();
    const start = list.find((s) => s.slug === last) ?? list.find((s) => s.pageCount > 0) ?? list[0];
    setSpace(start.slug);
  }, [space, spaces.data]);

  // No query: the recently changed documents and boards, so the common case needs no typing.
  const hits = useQuery({
    queryKey: ['teams-config-search', space, term],
    queryFn: () => api.search(term ? `${term} ${KIND_FILTER}` : KIND_FILTER, space, { limit: 40 }),
    enabled: space !== '',
  });
  const results = (hits.data?.hits ?? []).filter((h) => h.kind === undefined || TAB_KINDS.has(h.kind));

  // The save handler reads the choice from a ref, so it is registered once.
  const selectedRef = useRef<SearchHit | null>(null);
  selectedRef.current = selected;
  useEffect(() => {
    pages.config.registerOnSaveHandler((saveEvent) => {
      const hit = selectedRef.current;
      if (!hit) {
        saveEvent.notifyFailure('no page selected');
        return;
      }
      const origin = window.location.origin;
      const id = encodeURIComponent(hit.id);
      const sp = encodeURIComponent(hit.space);
      pages.config
        .setConfig({
          entityId: hit.id,
          contentUrl: `${origin}/teams/tab?space=${sp}&page=${id}`,
          websiteUrl: `${origin}/s/${sp}/p/${id}`,
          suggestedDisplayName: hit.title.slice(0, 50),
        })
        .then(() => saveEvent.notifySuccess())
        .catch((err: unknown) => saveEvent.notifyFailure(String(err)));
    });
  }, []);
  useEffect(() => {
    pages.config.setValidityState(selected !== null);
  }, [selected]);

  return (
    <div className="flex h-full flex-col gap-3 bg-white p-4 text-sm text-neutral-800 dark:bg-neutral-950 dark:text-neutral-200">
      <h1 className="text-base font-semibold">{t('teams.pickTitle')}</h1>
      <label className="flex flex-col gap-1">
        <span className="text-xs text-neutral-500">{t('teams.space')}</span>
        <select
          className="rounded-md border border-neutral-300 bg-transparent px-2 py-1.5 dark:border-neutral-700"
          value={space}
          onChange={(e) => {
            setSpace(e.target.value);
            rememberLastSpace(e.target.value);
            setSelected(null);
          }}
        >
          {(spaces.data?.spaces ?? []).map((s) => (
            <option key={s.slug} value={s.slug}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-xs text-neutral-500">{t('teams.searchLabel')}</span>
        <input
          className="rounded-md border border-neutral-300 bg-transparent px-2 py-1.5 dark:border-neutral-700"
          value={q}
          placeholder={t('teams.searchPlaceholder')}
          onChange={(e) => setQ(e.target.value)}
        />
      </label>
      {selected && <p className="font-medium">{t('teams.selected', { title: selected.title })}</p>}
      <ul className="min-h-0 flex-1 overflow-y-auto" aria-label={t('teams.searchLabel')}>
        {term === '' && results.length > 0 && <li className="pb-1 text-xs text-neutral-500">{t('teams.recentPages')}</li>}
        {!hits.isLoading && results.length === 0 && <li className="text-neutral-500">{t('teams.noResults')}</li>}
        {results.map((h) => (
          <li key={h.id}>
            <button
              type="button"
              onClick={() => setSelected(h)}
              className={`w-full rounded-md px-2 py-1.5 text-left hover:bg-neutral-100 dark:hover:bg-neutral-800 ${selected?.id === h.id ? 'bg-neutral-100 dark:bg-neutral-800' : ''}`}
            >
              <div className="font-medium">{h.title}</div>
              <div className="truncate text-xs text-neutral-500">{h.path}</div>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
