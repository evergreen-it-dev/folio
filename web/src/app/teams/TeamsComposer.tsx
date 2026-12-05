import { useRef, useState, type FormEvent } from 'react';
import { dialog } from '@microsoft/teams-js';
import { useQuery } from '@tanstack/react-query';
import { useLocation } from 'react-router';
import { useTranslation } from 'react-i18next';
import { ulid } from 'ulidx';
import type { PageMeta } from '@shared/contracts';
import { api } from '../api';
import { AuthProvider } from '../auth/AuthProvider';
import { canEditContent } from '../auth/roles';
import { useApiErrorText } from '../errorText';
import { PageContent } from '../routes/PageContent';
import { TeamsGate } from './TeamsGate';

const inputClass = 'rounded-md border border-neutral-300 bg-transparent px-2 py-1.5 dark:border-neutral-700';
const actionClass = 'rounded-md bg-neutral-900 px-3 py-1.5 font-medium text-white disabled:opacity-50 dark:bg-neutral-100 dark:text-neutral-900';

export function TeamsComposer() {
  const { search } = useLocation();
  const { t } = useTranslation('app');
  const params = new URLSearchParams(search);
  const kind = params.get('kind');
  const appIds = [params.get('app'), params.get('catalog')].filter((id): id is string => Boolean(id && /^[0-9a-f-]{36}$/i.test(id)));
  return (
    <TeamsGate fallbackHref="/">
      {appIds.length && (kind === 'doc' || kind === 'board') ? (
        <AuthProvider><ComposerForm kind={kind} appIds={appIds} /></AuthProvider>
      ) : <p className="p-4" role="alert">{t('teams.invalidCompose')}</p>}
    </TeamsGate>
  );
}

function ComposerForm({ kind, appIds }: { kind: 'doc' | 'board'; appIds: string[] }) {
  const { t } = useTranslation('app');
  const errorText = useApiErrorText();
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.listSpaces });
  const editable = spaces.data?.spaces.filter((space) => canEditContent(space.myRole)) ?? [];
  const [selected, setSelected] = useState('');
  const space = editable.find((candidate) => candidate.slug === selected)?.slug ?? editable[0]?.slug ?? '';
  const [title, setTitle] = useState('');
  const [page, setPage] = useState<PageMeta>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const submitted = useRef(false);
  const [inserting, setInserting] = useState(false);
  const attempt = useRef<{ key: string; id: string } | null>(null);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = title.trim();
    if (!space || !name || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    const key = JSON.stringify([space, kind, name]);
    if (attempt.current?.key !== key) attempt.current = { key, id: ulid() };
    try {
      setPage(await api.createPage({ id: attempt.current.id, space, parentPath: '', title: name, kind }));
    } catch (err) {
      setError(errorText(err, 'teams.createFailed'));
    } finally {
      setBusy(false);
      inFlight.current = false;
    }
  }

  if (page) {
    function insert() {
      // Teams keeps the dialog open until the bot answers submitAction; a second click would insert a second card.
      if (!page || submitted.current) return;
      submitted.current = true;
      setInserting(true);
      try {
        dialog.url.submit({ pageId: page.id }, appIds);
      } catch {
        submitted.current = false;
        setInserting(false);
        setError(t('teams.insertFailed'));
      }
    }
    return (
      <div className="flex h-full flex-col bg-white dark:bg-neutral-950">
        <div className="flex shrink-0 items-center gap-3 border-b border-neutral-200 p-2 text-sm dark:border-neutral-800">
          <span className="min-w-0 flex-1 truncate px-2 font-medium">{page.title}</span>
          <button type="button" className={actionClass} onClick={insert} disabled={inserting}>{t('teams.insertInMessage')}</button>
        </div>
        {error && <p className="px-4 py-2 text-sm text-red-600" role="alert">{error}</p>}
        <div className="min-h-0 flex-1 overflow-auto"><PageContent id={page.id} embedded startInEditMode /></div>
      </div>
    );
  }

  return (
    <form className="mx-auto flex w-full max-w-xl flex-col gap-4 p-5 text-sm" onSubmit={create}>
      <h1 className="text-base font-semibold">{t(kind === 'doc' ? 'teams.newDocument' : 'teams.newBoard')}</h1>
      {spaces.isPending ? <p role="status">{t('teams.loadingSpaces')}</p> : spaces.isError ? (
        <p role="alert">{errorText(spaces.error, 'teams.spacesFailed')}</p>
      ) : editable.length === 0 ? (
        <p>{t('teams.noWritableSpaces')}</p>
      ) : (
        <>
          <label className="flex flex-col gap-1">
            {t('teams.space')}
            <select className={inputClass} value={space} disabled={busy} onChange={(event) => setSelected(event.target.value)}>
              {editable.map((item) => <option key={item.slug} value={item.slug}>{item.name}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            {t('teams.pageTitle')}
            <input className={inputClass} required maxLength={200} disabled={busy} value={title} onChange={(event) => setTitle(event.target.value)} />
          </label>
          <button type="submit" className={`${actionClass} self-end`} disabled={busy || !title.trim()}>{t(busy ? 'teams.creating' : 'teams.create')}</button>
        </>
      )}
      {error && <p className="text-red-600" role="alert">{error}</p>}
    </form>
  );
}
