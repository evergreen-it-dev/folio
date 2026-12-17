import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, KeyRound, Loader2 } from 'lucide-react';
import type { AssistantConnectionCheck, AssistantOpenAiModelsResponse, ListOpenAiModelsBody, SaveAssistantProviderKeyBody } from '@shared/contracts';
import { ApiError } from '../api';
import { useApiErrorText } from '../errorText';
import { useToast } from '../ui/Toast';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { LabeledInput } from '../ui/LabeledInput';
import '../i18n/register';

const NEUTRAL_BUTTON_CLASS =
  'rounded-md border border-neutral-300 px-3 py-1.5 text-sm hover:bg-neutral-100 disabled:opacity-50 dark:border-neutral-700 dark:hover:bg-neutral-800';
const PRIMARY_BUTTON_CLASS =
  'flex items-center gap-1.5 rounded-md bg-neutral-900 px-3 py-1.5 text-sm text-white disabled:opacity-50 dark:bg-white dark:text-neutral-900';
const FORGET_BUTTON_CLASS =
  'rounded-md border border-neutral-300 px-3 py-1.5 text-sm text-red-600 hover:bg-red-50 disabled:opacity-50 dark:border-neutral-700 dark:text-red-400 dark:hover:bg-red-950/30';

/** Most model ids one connection may list (the server's limit). */
export const OPENAI_MAX_MODELS = 20;

export interface OpenAiCompatibleCardProps {
  /** Where the connection lives: the instance admin may use localhost / LAN / http addresses, the others only public https. */
  level: 'personal' | 'space' | 'instance';
  /** The saved connection, when there is one. */
  saved: { configured: boolean; baseUrl?: string | null; models?: string[]; detail?: string | null } | null;
  /** Encrypted storage is available (the key cannot be stored without it). */
  encryptionAvailable: boolean;
  /** Personal connections are switched off by the operator. */
  personalDisabled?: boolean;
  /** Short line about where the key in use comes from (personal level). */
  sourceNote?: string | null;
  onLoadModels: (body: ListOpenAiModelsBody) => Promise<AssistantOpenAiModelsResponse>;
  onSave: (body: SaveAssistantProviderKeyBody) => Promise<unknown>;
  /** Personal level only: checks the saved connection, or the one in the form. */
  onCheck?: (body: Partial<SaveAssistantProviderKeyBody>) => Promise<AssistantConnectionCheck>;
  onRemove?: () => Promise<unknown>;
  /** Called after a save or remove went through (refresh the queries). */
  onChanged: () => void;
}

/** Ids from the text area: one per line, commas also split, blanks and repeats dropped. */
export function parseModelIds(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map((id) => id.trim()).filter(Boolean))];
}

/**
 * The OpenAI-compatible connection (OpenRouter, Ollama, vLLM, LM Studio, ...): base URL, optional key and the list of model ids.
 * The models text area is the single source of truth; "Load models" fills a checkbox list that edits the same text.
 */
export function OpenAiCompatibleCard({ level, saved, encryptionAvailable, personalDisabled = false, sourceNote, onLoadModels, onSave, onCheck, onRemove, onChanged }: OpenAiCompatibleCardProps) {
  const { t } = useTranslation('app');
  const errorText = useApiErrorText();
  const showToast = useToast();
  const name = t('assistant.providers.openai.name');
  const connected = saved?.configured ?? false;
  const [baseUrl, setBaseUrl] = useState(saved?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState('');
  const [modelsText, setModelsText] = useState((saved?.models ?? []).join('\n'));
  const [loaded, setLoaded] = useState<string[]>([]);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const chosen = parseModelIds(modelsText);
  const urlOk = /^https?:\/\/\S+$/i.test(baseUrl.trim());
  const tooMany = chosen.length > OPENAI_MAX_MODELS;

  const load = useMutation({
    mutationFn: () => onLoadModels({ baseUrl: baseUrl.trim(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) }),
    onSuccess: (result) => {
      setLoaded(result.models);
      if (result.models.length === 0) showToast(t('assistant.providers.openai.noModels'), 'info');
    },
    onError: (err) => showToast(err instanceof ApiError && err.status === 502 ? t('assistant.providers.openai.unreachable') : errorText(err, 'assistant.providers.openai.loadFailed')),
  });
  const save = useMutation({
    mutationFn: () => onSave({ baseUrl: baseUrl.trim(), models: chosen, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) }),
    onSuccess: () => {
      setApiKey('');
      onChanged();
      showToast(t('assistant.providers.saved', { provider: name }), 'info');
    },
    onError: (err) => showToast(err instanceof ApiError && err.status === 400 ? t('assistant.providers.openai.saveRefused') : errorText(err, 'assistant.settings.saveFailed')),
  });
  const check = useMutation({
    mutationFn: () => onCheck!(connected && !apiKey.trim() && baseUrl.trim() === (saved?.baseUrl ?? '') ? {} : { baseUrl: baseUrl.trim(), models: chosen, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) }),
    onSuccess: (result) =>
      showToast(result.ok ? t('assistant.providers.checkOk', { provider: name }) : result.message || t('assistant.providers.openai.checkFailed'), result.ok ? 'info' : 'error'),
    onError: (err) => showToast(errorText(err, 'assistant.providers.checkError')),
  });
  const remove = useMutation({
    mutationFn: () => onRemove!(),
    onSuccess: () => {
      setConfirmingRemove(false);
      setBaseUrl('');
      setModelsText('');
      setLoaded([]);
      onChanged();
    },
    onError: (err) => {
      setConfirmingRemove(false);
      showToast(errorText(err, 'assistant.settings.forgetFailed'));
    },
  });

  const busy = load.isPending || save.isPending || check.isPending || remove.isPending;
  const disabled = busy || !encryptionAvailable;

  function toggleModel(id: string) {
    setModelsText((current) => {
      const ids = parseModelIds(current);
      return (ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id]).join('\n');
    });
  }

  if (personalDisabled) {
    return (
      <section aria-label={name} className="rounded-lg border border-neutral-200 p-3 dark:border-neutral-700">
        <h4 className="text-sm font-medium text-neutral-900 dark:text-neutral-100">{name}</h4>
        <p className="mt-2 text-xs text-neutral-500 dark:text-neutral-400">{t('assistant.providers.personalDisabled')}</p>
      </section>
    );
  }

  return (
    <section aria-label={name} className="flex flex-col gap-2 rounded-lg border border-neutral-200 p-3 dark:border-neutral-700">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium text-neutral-900 dark:text-neutral-100">{name}</h4>
        {connected ? (
          <span className="flex items-center gap-1.5 text-sm text-green-700 dark:text-green-400">
            <CheckCircle2 size={14} />
            {t('assistant.settings.connected')}
          </span>
        ) : (
          <span className="text-sm text-neutral-500 dark:text-neutral-400">{t('assistant.providers.notConnected')}</span>
        )}
      </div>
      {connected && (
        <div className="flex flex-col gap-0.5 text-xs text-neutral-500 dark:text-neutral-400">
          {sourceNote && <p>{sourceNote}</p>}
          {saved?.baseUrl && <p className="break-all">{t('assistant.providers.openai.savedBaseUrl', { url: saved.baseUrl })}</p>}
          {saved?.models && saved.models.length > 0 && <p className="break-all">{t('assistant.providers.openai.savedModels', { models: saved.models.join(', ') })}</p>}
          {saved?.detail && <p>{saved.detail}</p>}
        </div>
      )}
      <p role="note" className="rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
        {t('assistant.providers.openai.notice')}
      </p>

      <div>
        <LabeledInput
          label={t('assistant.providers.openai.baseUrlLabel')}
          type="url"
          autoComplete="off"
          value={baseUrl}
          onChange={(event) => setBaseUrl(event.target.value)}
          placeholder={t('assistant.providers.openai.baseUrlPlaceholder')}
          disabled={disabled}
        />
        <p className="mt-1 text-xs text-neutral-400">{t(level === 'instance' ? 'assistant.providers.openai.baseUrlHintInstance' : 'assistant.providers.openai.baseUrlHintPublic')}</p>
      </div>
      <div>
        <LabeledInput
          label={t('assistant.providers.openai.keyLabel')}
          type="password"
          autoComplete="off"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder={connected ? t('assistant.providers.openai.keyPlaceholderSaved') : t('assistant.providers.openai.keyPlaceholder')}
          disabled={disabled}
        />
        <p className="mt-1 text-xs text-neutral-400">{t(connected ? 'assistant.providers.openai.keyHintSaved' : 'assistant.providers.openai.keyHint')}</p>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`openai-models-${level}`} className="text-sm font-medium text-neutral-700 dark:text-neutral-200">
          {t('assistant.providers.openai.modelsLabel')}
        </label>
        <textarea
          id={`openai-models-${level}`}
          value={modelsText}
          onChange={(event) => setModelsText(event.target.value)}
          rows={3}
          spellCheck={false}
          disabled={disabled}
          placeholder={t('assistant.providers.openai.modelsPlaceholder')}
          className="w-full rounded-md border border-neutral-300 bg-white px-3 py-2 font-mono text-sm dark:border-neutral-700 dark:bg-neutral-900"
        />
        <p className={`text-xs ${tooMany ? 'text-red-600 dark:text-red-400' : 'text-neutral-400'}`}>
          {tooMany ? t('assistant.providers.openai.tooMany', { max: OPENAI_MAX_MODELS }) : t('assistant.providers.openai.modelsHint', { max: OPENAI_MAX_MODELS })}
        </p>
        <div>
          <button type="button" onClick={() => load.mutate()} disabled={disabled || !urlOk} className={NEUTRAL_BUTTON_CLASS}>
            {load.isPending ? <Loader2 size={14} className="animate-spin" /> : t('assistant.providers.openai.loadModels')}
          </button>
        </div>
        {loaded.length > 0 && (
          <fieldset className="mt-1 max-h-40 overflow-y-auto rounded-md border border-neutral-200 p-2 dark:border-neutral-700">
            <legend className="px-1 text-xs text-neutral-500 dark:text-neutral-400">{t('assistant.providers.openai.loadedLegend', { count: loaded.length })}</legend>
            {loaded.map((id) => (
              <label key={id} className="flex items-center gap-2 py-0.5 text-sm text-neutral-800 dark:text-neutral-100">
                <input type="checkbox" checked={chosen.includes(id)} onChange={() => toggleModel(id)} disabled={disabled} />
                <span className="min-w-0 truncate font-mono text-xs" title={id}>
                  {id}
                </span>
              </label>
            ))}
          </fieldset>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => save.mutate()}
          disabled={disabled || !urlOk || chosen.length === 0 || tooMany}
          className={PRIMARY_BUTTON_CLASS}
        >
          {save.isPending ? <Loader2 size={14} className="animate-spin" /> : <KeyRound size={14} />}
          {t('assistant.settings.save')}
        </button>
        {onCheck && connected && (
          <button type="button" onClick={() => check.mutate()} disabled={busy} className={NEUTRAL_BUTTON_CLASS}>
            {check.isPending ? <Loader2 size={14} className="animate-spin" /> : t('assistant.settings.check')}
          </button>
        )}
        {onRemove && connected && (
          <button type="button" onClick={() => setConfirmingRemove(true)} disabled={busy} className={FORGET_BUTTON_CLASS}>
            {t(level === 'personal' ? 'assistant.settings.disconnect' : 'assistant.sharedKey.remove')}
          </button>
        )}
      </div>

      {confirmingRemove && (
        <ConfirmDialog
          title={t(level === 'personal' ? 'assistant.settings.disconnect' : 'assistant.sharedKey.removeTitle')}
          destructive
          confirmLabel={t(level === 'personal' ? 'assistant.settings.disconnect' : 'assistant.sharedKey.remove')}
          busy={remove.isPending}
          onCancel={() => setConfirmingRemove(false)}
          onConfirm={() => remove.mutate()}
        >
          {t(level === 'personal' ? 'assistant.settings.forgetConfirmBody' : 'assistant.sharedKey.removeConfirmBody')}
        </ConfirmDialog>
      )}
    </section>
  );
}
