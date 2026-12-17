import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { useApiErrorText } from '../errorText';
import { Modal } from '../ui/Modal';
import { LabeledInput } from '../ui/LabeledInput';
import '../i18n/register';

const FORM_ID = 'git-token-form';

export interface GitTokenDialogProps {
  space: string;
  onClose: () => void;
}

/**
 * "Replace access token" on a space that already has a repository (space menu, admins only; the API is gated the
 * same way). The server tries the new token against the remote before storing it and keeps the old one on a refusal.
 */
export function GitTokenDialog({ space, onClose }: GitTokenDialogProps) {
  const { t } = useTranslation('app');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const [token, setToken] = useState('');

  const save = useMutation({
    mutationFn: () => api.setSpaceGitToken(space, token.trim()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['spaces'] });
      onClose();
    },
  });
  const canSubmit = token.trim().length > 0 && !save.isPending;

  return (
    <Modal
      title={t('sidebar.gitToken.title')}
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-3 py-1.5 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            {t('ui.cancel')}
          </button>
          <button
            type="submit"
            form={FORM_ID}
            disabled={!canSubmit}
            className="rounded-md bg-neutral-900 px-3 py-1.5 text-sm text-white disabled:opacity-50 dark:bg-white dark:text-neutral-900"
          >
            {save.isPending ? t('sidebar.gitToken.saving') : t('sidebar.gitToken.save')}
          </button>
        </>
      }
    >
      <p className="mb-3 text-sm text-neutral-600 dark:text-neutral-400">{t('sidebar.gitToken.description')}</p>
      <form
        id={FORM_ID}
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit) save.mutate();
        }}
      >
        <LabeledInput
          label={t('git.credentials.token')}
          type="password"
          autoFocus
          autoComplete="off"
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
        {save.isError && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {errorText(save.error, 'sidebar.gitToken.failed')}
          </p>
        )}
      </form>
    </Modal>
  );
}
