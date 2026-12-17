import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { NewPageMode } from '@shared/newPageMode';
import { api } from '../api';
import { useApiErrorText } from '../errorText';
import { Modal } from '../ui/Modal';
import '../i18n/register';

/** `null` is "follow the instance default" (FOLIO_NEW_PAGE_MODE). */
type Choice = NewPageMode | null;

/**
 * Space menu "Default mode for new pages…" (space admins; the API checks the role too): how a page opens right after
 * someone makes it with «+» or from a template. Pattern: AgentSettingsDialog.
 */
export function NewPageModeDialog({ space, onClose }: { space: string; onClose: () => void }) {
  const { t } = useTranslation('app');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const spaces = useQuery({ queryKey: ['spaces'], queryFn: api.listSpaces });
  const config = useQuery({ queryKey: ['config'], queryFn: api.getConfig, retry: false });
  const current: Choice = spaces.data?.spaces.find((s) => s.slug === space)?.newPageModeOverride ?? null;
  const instanceMode: NewPageMode = config.data?.newPageMode ?? 'reading';
  const [draft, setDraft] = useState<Choice | undefined>(undefined);
  const choice = draft === undefined ? current : draft;

  const save = useMutation({
    mutationFn: () => api.updateNewPageMode(space, choice),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['spaces'] });
      onClose();
    },
  });

  const option = (value: Choice) => (
    <label key={value ?? 'instance'} className="flex cursor-pointer items-center gap-3">
      <input type="radio" name="new-page-mode" checked={choice === value} onChange={() => setDraft(value)} className="h-4 w-4 shrink-0" />
      <span className="text-sm">
        {value === null ? t('newPageMode.instance', { mode: t(`newPageMode.${instanceMode}`) }) : t(`newPageMode.${value}`)}
      </span>
    </label>
  );

  return (
    <Modal
      title={t('newPageMode.title')}
      onClose={save.isPending ? () => {} : onClose}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={save.isPending} className="rounded-md px-3 py-1.5 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800">
            {t('ui.cancel')}
          </button>
          <button
            type="button"
            onClick={() => save.mutate()}
            disabled={save.isPending || choice === current}
            className="rounded-md bg-neutral-900 px-3 py-1.5 text-sm text-white disabled:opacity-50 dark:bg-white dark:text-neutral-900"
          >
            {save.isPending ? t('newPageMode.saving') : t('newPageMode.save')}
          </button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <p className="text-xs leading-snug text-neutral-500 dark:text-neutral-400">{t('newPageMode.intro')}</p>
        <fieldset className="flex flex-col gap-3">
          <legend className="sr-only">{t('newPageMode.title')}</legend>
          {([null, 'reading', 'live', 'source'] as const).map((value) => option(value))}
        </fieldset>
        <p className="text-xs leading-snug text-neutral-500 dark:text-neutral-400">{t('newPageMode.note')}</p>
        {save.isError && (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400">
            {errorText(save.error, 'newPageMode.saveFailed')}
          </p>
        )}
      </div>
    </Modal>
  );
}
