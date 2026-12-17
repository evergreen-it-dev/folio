import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { DEFAULT_JOURNAL_FOLDER, type JournalSettings } from '@shared/journal';
import { api } from '../api';
import { useApiErrorText } from '../errorText';
import { Modal } from '../ui/Modal';
import '../i18n/register';

/**
 * Space menu "Journal…" (space admins; the API checks the role too): a daily page per day in one folder of the
 * space, optionally made from one of the space's page templates. Pattern: AgentSettingsDialog.
 */
export function JournalSettingsDialog({ space, onClose }: { space: string; onClose: () => void }) {
  const { data } = useQuery({ queryKey: ['spaces'], queryFn: api.listSpaces });
  // The form starts from the stored values, so it waits for the list (normally cached already: the sidebar reads it).
  if (!data) return null;
  return <JournalSettingsForm space={space} current={data.spaces.find((s) => s.slug === space)?.journal} onClose={onClose} />;
}

function JournalSettingsForm({ space, current, onClose }: { space: string; current: JournalSettings | undefined; onClose: () => void }) {
  const { t } = useTranslation('app');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const templates = useQuery({ queryKey: ['templates', space], queryFn: () => api.getTemplates(space) });

  const [enabled, setEnabled] = useState(current !== undefined);
  const [folder, setFolder] = useState(current?.folder ?? DEFAULT_JOURNAL_FOLDER);
  const [template, setTemplate] = useState(current?.template ?? '');

  const trimmed = folder.trim();
  const folderProblem = enabled && (trimmed === '' || /^[/\\]/.test(trimmed) || trimmed.split('/').some((s) => s === '..' || s === '.' || s.startsWith('.') || s.toLowerCase() === 'assets') || trimmed.includes('\\'));
  const unchanged = enabled ? current?.folder === trimmed.replace(/\/+$/, '') && (current?.template ?? '') === template : current === undefined;

  const save = useMutation({
    mutationFn: () => api.updateJournalSettings(space, enabled ? { folder: trimmed, template: template || null } : { folder: null }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['spaces'] });
      void queryClient.invalidateQueries({ queryKey: ['journal', space] });
      onClose();
    },
  });

  return (
    <Modal
      title={t('journal.settings.title')}
      onClose={save.isPending ? () => {} : onClose}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={save.isPending} className="rounded-md px-3 py-1.5 text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800">
            {t('ui.cancel')}
          </button>
          <button
            type="button"
            onClick={() => save.mutate()}
            disabled={save.isPending || unchanged || folderProblem}
            className="rounded-md bg-neutral-900 px-3 py-1.5 text-sm text-white disabled:opacity-50 dark:bg-white dark:text-neutral-900"
          >
            {save.isPending ? t('journal.settings.saving') : t('journal.settings.save')}
          </button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <p className="text-xs leading-snug text-neutral-500 dark:text-neutral-400">{t('journal.settings.intro')}</p>
        <label className="flex cursor-pointer items-center gap-3">
          <input type="checkbox" role="switch" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="h-4 w-4 shrink-0" />
          <span className="text-sm font-medium">{t('journal.settings.enable')}</span>
        </label>
        <div className="flex flex-col gap-1">
          <label htmlFor="journal-folder" className="text-sm font-medium">
            {t('journal.settings.folder')}
          </label>
          <input
            id="journal-folder"
            value={folder}
            disabled={!enabled}
            onChange={(e) => setFolder(e.target.value)}
            spellCheck={false}
            aria-invalid={folderProblem || undefined}
            aria-describedby="journal-folder-hint"
            className="rounded-md border border-neutral-300 bg-white px-2 py-1.5 text-sm disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-900"
          />
          <p id="journal-folder-hint" className={`text-xs leading-snug ${folderProblem ? 'text-red-600 dark:text-red-400' : 'text-neutral-500 dark:text-neutral-400'}`}>
            {folderProblem ? t('journal.settings.folderInvalid') : t('journal.settings.folderHint', { folder: trimmed.replace(/\/+$/, '') || DEFAULT_JOURNAL_FOLDER })}
          </p>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="journal-template" className="text-sm font-medium">
            {t('journal.settings.template')}
          </label>
          <select
            id="journal-template"
            value={template}
            disabled={!enabled}
            onChange={(e) => setTemplate(e.target.value)}
            className="rounded-md border border-neutral-300 bg-white px-2 py-1.5 text-sm disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-900"
          >
            <option value="">{t('journal.settings.templateNone')}</option>
            {(templates.data?.templates ?? []).filter((tpl) => tpl.kind === 'doc').map((tpl) => (
              <option key={tpl.id} value={tpl.id}>
                {tpl.title}
              </option>
            ))}
          </select>
          <p className="text-xs leading-snug text-neutral-500 dark:text-neutral-400">
            {t('journal.settings.templateHint', { date: '{{date}}', author: '{{author}}', title: '{{title}}' })}
          </p>
        </div>
        {save.isError && (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400">
            {errorText(save.error, 'journal.settings.saveFailed')}
          </p>
        )}
      </div>
    </Modal>
  );
}
