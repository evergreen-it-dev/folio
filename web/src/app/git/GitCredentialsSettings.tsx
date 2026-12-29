import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { FolderSync, Pencil, Plus, Trash2 } from 'lucide-react';
import type { GitCredentialInfo } from '@shared/contracts';
import { api } from '../api';
import { useApiErrorText } from '../errorText';
import { useToast } from '../ui/Toast';
import { Modal } from '../ui/Modal';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { GitCredentialForm } from './GitCredentialForm';
import { ApplyGitTokenToSpaces } from './ApplyGitTokenToSpaces';
import { spacesTakingTokenOf } from '../sidebar/gitRepos';
import { ConfluenceCredentialsSection } from './ConfluenceCredentialsSection';
import { ConnectGitHubButton, useGitHubOAuthEnabled, type GitConnectResult } from './ConnectGitHubButton';
import { clearGitConnectResult } from './gitConnectReturn';
import '../i18n/register';

export interface GitCredentialsSettingsProps {
  onClose: () => void;
  /** Set when the app was just reopened after "Connect with GitHub" (`?gitConnect=`): shown once as a toast. */
  connectResult?: GitConnectResult | null;
}

const CREDENTIALS_QUERY_KEY = ['git-credentials'] as const;

// Brand names — not translated in any language.
const PROVIDER_LABEL: Record<GitCredentialInfo['provider'], string> = { github: 'GitHub', gitlab: 'GitLab' };

type Tab = 'git' | 'confluence';

/**
 * "Git access" (round 11) — user-menu section: saved git PATs, list/add/
 * change/delete, and giving a saved token to the spaces already connected to
 * its host (ApplyGitTokenToSpaces). Never shows a token value — only metadata, same one-time-reveal-
 * elsewhere convention as ApiTokensModal.tsx (there it's shown once on
 * create; a git credential's token is never echoed back at all, not even
 * once).
 *
 * Round 22b adds a "Confluence" tab alongside the original (now-tabbed) Git
 * list — same two saved-credentials concept, different provider — rather
 * than renaming this dialog: the menu entry that opens it keeps meaning
 * exactly what it always has, same "specific label, broader tabbed content"
 * shape as tokens/ApiTokensModal.tsx's own MCP tabs.
 */
export function GitCredentialsSettings({ onClose, connectResult = null }: GitCredentialsSettingsProps) {
  const { t } = useTranslation('app');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const showToast = useToast();
  const [tab, setTab] = useState<Tab>('git');
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<GitCredentialInfo | null>(null);
  const [applying, setApplying] = useState<GitCredentialInfo | null>(null);
  const [removing, setRemoving] = useState<GitCredentialInfo | null>(null);

  const credentials = useQuery({ queryKey: CREDENTIALS_QUERY_KEY, queryFn: api.getGitCredentials, retry: false });
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.listSpaces });
  const spacesFor = (cred: GitCredentialInfo) => spacesTakingTokenOf(cred.host, spaces.data?.spaces ?? []);
  const githubOAuth = useGitHubOAuthEnabled();

  // A ref, not state: StrictMode runs effects twice, the toast must appear once.
  const connectResultShown = useRef(false);
  useEffect(() => {
    if (!connectResult || connectResultShown.current) return;
    connectResultShown.current = true;
    if (connectResult === 'ok') showToast(t('git.credentials.github.connected'), 'info');
    else showToast(t(`git.credentials.github.errors.${connectResult}`));
    clearGitConnectResult();
  }, [connectResult, showToast, t]);

  function invalidate() {
    queryClient.invalidateQueries({ queryKey: CREDENTIALS_QUERY_KEY });
  }

  function onSaved(cred: GitCredentialInfo) {
    setAdding(false);
    setEditing(null);
    invalidate();
    showToast(t('git.credentials.saved'), 'info');
    if (spacesFor(cred).length > 0) setApplying(cred);
  }

  const remove = useMutation({
    mutationFn: (id: string) => api.deleteGitCredential(id),
    onSuccess: () => {
      setRemoving(null);
      invalidate();
    },
    onError: (err) => showToast(errorText(err, 'git.credentials.deleteFailed')),
  });

  return (
    <Modal title={t('git.credentials.title')} onClose={onClose}>
      <div role="tablist" className="mb-3 flex gap-1 rounded-md bg-neutral-100 p-1 dark:bg-neutral-800">
        <TabButton active={tab === 'git'} onClick={() => setTab('git')}>
          Git
        </TabButton>
        <TabButton active={tab === 'confluence'} onClick={() => setTab('confluence')}>
          Confluence
        </TabButton>
      </div>

      {tab === 'confluence' && <ConfluenceCredentialsSection />}

      {tab === 'git' && applying && (
        <ApplyGitTokenToSpaces key={applying.id} credential={applying} spaces={spacesFor(applying)} onClose={() => setApplying(null)} />
      )}

      {tab === 'git' && !applying && (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('git.credentials.intro')}</p>

          {githubOAuth && (
            <div className="flex flex-col gap-1">
              <ConnectGitHubButton />
              <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('git.credentials.github.connectHint')}</p>
            </div>
          )}

          {credentials.isLoading && <p className="text-sm text-neutral-400">{t('ui.loading')}</p>}
          {credentials.isError && (
            <p className="text-sm text-red-600 dark:text-red-400">{t('git.credentials.loadFailed')}</p>
          )}
          {credentials.data && credentials.data.credentials.length === 0 && !adding && (
            <p className="text-sm text-neutral-400">{t('git.credentials.empty')}</p>
          )}

          {credentials.data && credentials.data.credentials.length > 0 && (
            <ul className="flex flex-col gap-1.5">
              {credentials.data.credentials.map((cred) => editing?.id === cred.id ? (
                <li key={cred.id}>
                  <GitCredentialForm editing={cred} onSaved={onSaved} onCancel={() => setEditing(null)} />
                </li>
              ) : (
                <li
                  key={cred.id}
                  className="flex items-center justify-between gap-2 rounded-md border border-neutral-200 px-2.5 py-1.5 dark:border-neutral-700"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-sm text-neutral-900 dark:text-neutral-100">
                      <span className="truncate">{cred.label || PROVIDER_LABEL[cred.provider]}</span>
                      {cred.source === 'oauth' && (
                        <span
                          title={cred.accountLogin ? t('git.credentials.github.oauthBadgeTitle', { login: cred.accountLogin }) : undefined}
                          className="shrink-0 rounded bg-neutral-100 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300"
                        >
                          {t('git.credentials.github.oauthBadge')}
                        </span>
                      )}
                    </div>
                    <div className="truncate text-xs text-neutral-500 dark:text-neutral-400">
                      {PROVIDER_LABEL[cred.provider]} · {cred.host}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center">
                    {spacesFor(cred).length > 0 && (
                      <button
                        type="button"
                        title={t('git.credentials.apply.action')}
                        aria-label={t('git.credentials.apply.actionNamed', { name: cred.label || cred.host })}
                        onClick={() => setApplying(cred)}
                        className="rounded p-1.5 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
                      >
                        <FolderSync size={14} />
                      </button>
                    )}
                    {cred.source === 'pat' && (
                      <button
                        type="button"
                        title={t('git.credentials.edit.action')}
                        aria-label={t('git.credentials.edit.actionNamed', { name: cred.label || cred.host })}
                        onClick={() => {
                          setAdding(false);
                          setEditing(cred);
                        }}
                        className="rounded p-1.5 text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
                      >
                        <Pencil size={14} />
                      </button>
                    )}
                    <button
                      type="button"
                      title={t('ui.delete')}
                      aria-label={t('git.credentials.deleteNamed', { name: cred.label || cred.host })}
                      onClick={() => setRemoving(cred)}
                      className="rounded p-1.5 text-neutral-400 hover:bg-neutral-100 hover:text-red-600 dark:hover:bg-neutral-800"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {adding ? (
            <GitCredentialForm
              onSaved={onSaved}
              onCancel={() => setAdding(false)}
            />
          ) : (
            <button
              type="button"
              onClick={() => {
                setEditing(null);
                setAdding(true);
              }}
              className="flex items-center justify-center gap-1.5 rounded-md border border-dashed border-neutral-300 px-3 py-1.5 text-sm text-neutral-600 hover:bg-neutral-50 dark:border-neutral-700 dark:text-neutral-400 dark:hover:bg-neutral-900"
            >
              <Plus size={14} />
              {t('git.credentials.connectPrompt')}
            </button>
          )}
        </div>
      )}

      {removing && (
        <ConfirmDialog
          title={t('git.credentials.deleteConfirmTitle')}
          destructive
          confirmLabel={t('ui.delete')}
          busy={remove.isPending}
          onCancel={() => setRemoving(null)}
          onConfirm={() => remove.mutate(removing.id)}
        >
          {t('git.credentials.deleteConfirmBody')}
        </ConfirmDialog>
      )}
    </Modal>
  );
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={`flex-1 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
        active
          ? 'bg-white text-neutral-900 shadow-sm dark:bg-neutral-700 dark:text-neutral-100'
          : 'text-neutral-500 hover:text-neutral-700 dark:text-neutral-400 dark:hover:text-neutral-200'
      }`}
    >
      {children}
    </button>
  );
}
