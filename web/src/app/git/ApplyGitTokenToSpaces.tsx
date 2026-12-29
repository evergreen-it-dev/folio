import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Check, Loader2 } from 'lucide-react';
import type { GitCredentialInfo, SpaceInfo } from '@shared/contracts';
import { api } from '../api';
import { useApiErrorText } from '../errorText';
import { normalizeRepoUrlForDisplay } from '../sidebar/gitRepos';
import '../i18n/register';

/** Over plain http the token travels in the clear: such a space is shown as it is and has to be chosen. */
const isPlainHttp = (space: SpaceInfo) => /^http:\/\//i.test(space.git?.repoUrl ?? '');

type Outcome = { state: 'checking' | 'done' } | { state: 'failed'; message: string };

export interface ApplyGitTokenToSpacesProps {
  credential: GitCredentialInfo;
  spaces: SpaceInfo[];
  onClose: () => void;
}

/**
 * Every space keeps a copy of the token it was created with, so a token changed in "Git access" has to be given to each
 * of them. One request per space: the server tries the token against that space's repository and keeps the old one on a
 * refusal, so one failure does not stop the others.
 */
export function ApplyGitTokenToSpaces({ credential, spaces, onClose }: ApplyGitTokenToSpacesProps) {
  const { t } = useTranslation('app');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const [chosen, setChosen] = useState(() => new Set(spaces.filter((s) => !isPlainHttp(s)).map((s) => s.slug)));
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [running, setRunning] = useState(false);

  const isDone = (slug: string) => outcomes[slug]?.state === 'done';
  const pending = spaces.filter((s) => chosen.has(s.slug) && !isDone(s.slug));
  const allDone = spaces.length > 0 && spaces.every((s) => isDone(s.slug));

  async function run() {
    setRunning(true);
    for (const { slug } of pending) {
      setOutcomes((prev) => ({ ...prev, [slug]: { state: 'checking' } }));
      let outcome: Outcome;
      try {
        await api.applySavedGitToken(slug, credential.id);
        outcome = { state: 'done' };
      } catch (err) {
        outcome = { state: 'failed', message: errorText(err, 'sidebar.gitToken.failed') };
      }
      setOutcomes((prev) => ({ ...prev, [slug]: outcome }));
    }
    setRunning(false);
    void queryClient.invalidateQueries({ queryKey: ['spaces'] });
  }

  return (
    <div className="flex flex-col gap-3">
      <div>
        <p className="text-sm font-medium text-neutral-900 dark:text-neutral-100">{t('git.credentials.apply.title')}</p>
        <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">{t('git.credentials.apply.intro', { host: credential.host })}</p>
      </div>
      <ul className="flex max-h-72 flex-col gap-0.5 overflow-y-auto">
        {spaces.map((space) => {
          const outcome = outcomes[space.slug];
          return (
            <li key={space.slug}>
              <label className="flex items-start gap-2 rounded-md px-1.5 py-1 text-sm hover:bg-neutral-50 dark:hover:bg-neutral-800">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={chosen.has(space.slug)}
                  disabled={running || outcome?.state === 'done'}
                  onChange={(e) => {
                    const next = new Set(chosen);
                    if (e.target.checked) next.add(space.slug);
                    else next.delete(space.slug);
                    setChosen(next);
                  }}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-neutral-900 dark:text-neutral-100">{space.name}</span>
                  <span className="block truncate text-xs text-neutral-500 dark:text-neutral-400">{isPlainHttp(space) ? space.git!.repoUrl : normalizeRepoUrlForDisplay(space.git!.repoUrl!)}</span>
                  {outcome?.state === 'failed' && (
                    <span role="alert" className="block text-xs text-red-600 dark:text-red-400">
                      {outcome.message}
                    </span>
                  )}
                </span>
                {outcome?.state === 'checking' && <Loader2 size={14} className="mt-1 shrink-0 animate-spin text-neutral-400" aria-label={t('sidebar.gitToken.saving')} />}
                {outcome?.state === 'done' && (
                  <span className="flex shrink-0 items-center gap-1 text-xs text-green-700 dark:text-green-400">
                    <Check size={14} aria-hidden />
                    {t('git.credentials.apply.done')}
                  </span>
                )}
              </label>
            </li>
          );
        })}
      </ul>
      <div className="flex justify-end gap-2">
        <button
          type="button"
          disabled={running}
          onClick={onClose}
          className="rounded-md px-3 py-1.5 text-sm hover:bg-neutral-100 disabled:opacity-50 dark:hover:bg-neutral-800"
        >
          {t(Object.keys(outcomes).length > 0 ? 'ui.close' : 'git.credentials.apply.later')}
        </button>
        {!allDone && (
          <button
            type="button"
            disabled={running || pending.length === 0}
            onClick={() => void run()}
            className="rounded-md bg-neutral-900 px-3 py-1.5 text-sm text-white disabled:opacity-50 dark:bg-white dark:text-neutral-900"
          >
            {running ? t('sidebar.gitToken.saving') : t('git.credentials.apply.submit', { n: pending.length })}
          </button>
        )}
      </div>
    </div>
  );
}
