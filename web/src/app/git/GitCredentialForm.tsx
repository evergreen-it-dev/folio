import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { GitCredentialInfo } from '@shared/contracts';
import { api } from '../api';
import { useApiErrorText } from '../errorText';
import { useToast } from '../ui/Toast';
import { LabeledInput } from '../ui/LabeledInput';
import { useGitHubOAuthEnabled } from './ConnectGitHubButton';
import '../i18n/register';

/** Bare host from what the user typed ("https://GitHub.com/" -> "github.com"), or null when it does not look like one. */
function bareHost(raw: string): string | null {
  const host = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  return /^[a-z0-9.-]+(:\d+)?$/.test(host) ? host : null;
}

/** Where the user creates a token with the scopes Folio needs, on the provider's own site. */
export function createTokenUrl(provider: 'github' | 'gitlab', rawHost: string): string {
  if (provider === 'github') {
    const host = bareHost(rawHost) ?? 'github.com';
    return `https://${host}/settings/tokens/new?scopes=repo&description=Folio`;
  }
  const host = bareHost(rawHost) ?? 'gitlab.com';
  return `https://${host}/-/user_settings/personal_access_tokens?name=Folio&scopes=read_api,write_repository`;
}

export interface GitCredentialFormProps {
  onSaved: (credential: GitCredentialInfo) => void;
  onCancel?: () => void;
  /** Change the token of this saved credential: the host and the provider stay. */
  editing?: GitCredentialInfo;
}

/**
 * "Connect GitLab/GitHub" (round 11): host + provider + token + label ->
 * POST /api/me/git-credentials. Shared by CreateSpaceDialog's inline
 * "connect" affordance and the user-menu "Git access" section, so the one
 * form only needs building/maintaining once.
 */
export function GitCredentialForm({ onSaved, onCancel, editing }: GitCredentialFormProps) {
  const { t } = useTranslation('app');
  const errorText = useApiErrorText();
  const showToast = useToast();
  const [host, setHost] = useState(editing?.host ?? '');
  const [provider, setProvider] = useState<'github' | 'gitlab'>(editing?.provider ?? 'github');
  const [token, setToken] = useState('');
  // A credential without a label is listed under its host.
  const [label, setLabel] = useState(editing && editing.label !== editing.host ? editing.label : '');
  const githubOAuth = useGitHubOAuthEnabled();

  const save = useMutation({
    mutationFn: () =>
      api.saveGitCredential({ host: host.trim(), provider, token: token.trim(), label: label.trim() || undefined }),
    onSuccess: (credential) => onSaved(credential),
    onError: (err) => showToast(errorText(err, 'git.credentials.saveFailed')),
  });

  const canSave = host.trim().length > 0 && token.trim().length > 0;

  return (
    <div className="flex flex-col gap-2 rounded-md border border-neutral-200 p-3 dark:border-neutral-700">
      {editing ? (
        <p className="text-sm font-medium text-neutral-900 dark:text-neutral-100">{t('git.credentials.edit.title', { host: editing.host })}</p>
      ) : (
        <>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-neutral-600 dark:text-neutral-400">{t('git.credentials.provider')}</span>
            <select
              value={provider}
              onChange={(e) => setProvider(e.target.value as 'github' | 'gitlab')}
              className="rounded-md border border-neutral-300 bg-transparent px-2 py-1.5 text-sm text-neutral-800 dark:border-neutral-700 dark:text-neutral-200"
            >
              <option value="github">GitHub</option>
              <option value="gitlab">GitLab</option>
            </select>
          </label>
          <LabeledInput label={t('git.credentials.host')} placeholder="github.com" value={host} onChange={(e) => setHost(e.target.value)} />
        </>
      )}
      <LabeledInput
        label={t('git.credentials.token')}
        type="password"
        autoFocus={!!editing}
        autoComplete="off"
        placeholder="ghp_… / glpat-…"
        value={token}
        onChange={(e) => setToken(e.target.value)}
      />
      <p className="-mt-1 text-xs text-neutral-500 dark:text-neutral-400">
        {t(provider === 'github' ? 'git.credentials.tokenHelp.github' : 'git.credentials.tokenHelp.gitlab')}{' '}
        <a
          href={createTokenUrl(provider, host)}
          target="_blank"
          rel="noopener noreferrer"
          className="text-blue-600 underline underline-offset-2 dark:text-blue-400"
        >
          {t('git.credentials.tokenHelp.createLink')}
        </a>
        {!editing && provider === 'github' && githubOAuth && <span className="mt-1 block">{t('git.credentials.tokenHelp.oauthNote')}</span>}
      </p>
      <LabeledInput
        label={t('git.credentials.label')}
        placeholder={t('git.credentials.labelPlaceholder')}
        value={label}
        onChange={(e) => setLabel(e.target.value)}
      />
      {save.isError && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">
          {errorText(save.error, 'git.credentials.saveFailed')}
        </p>
      )}
      <div className="flex justify-end gap-2">
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md px-3 py-1.5 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            {t('ui.cancel')}
          </button>
        )}
        <button
          type="button"
          disabled={!canSave || save.isPending}
          onClick={() => save.mutate()}
          className="rounded-md bg-neutral-900 px-3 py-1.5 text-sm text-white disabled:opacity-50 dark:bg-white dark:text-neutral-900"
        >
          {save.isPending ? t('git.credentials.connecting') : t(editing ? 'git.credentials.edit.save' : 'git.credentials.connect')}
        </button>
      </div>
    </div>
  );
}
