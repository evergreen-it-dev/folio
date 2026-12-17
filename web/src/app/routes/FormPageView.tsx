import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import type { FormFieldChoices, SubmitFormBody } from '@shared/contracts';
import { isFormParseError, parseFormFile } from '@shared/forms/codec';
import { FormRenderer } from '../../forms/FormRenderer';
import type { FormSubmitOutcome } from '../../forms/FormRenderer';
import { api, ApiError } from '../api';
import { useApiErrorText } from '../errorText';
import { FormDefinitionEditor } from './FormDefinitionEditor';
import { loadBuilderDraft } from './formBuilderDraft';
import { useAuthOptional } from '../auth/AuthProvider';
import { answersDraftKey, builderDraftKey } from '../../forms/draftStorage';
import { track } from '../../analytics';
import '../i18n/register';

export interface FormPageViewProps {
  pageId: string;
  /** Undefined for a share guest (no session -> GET /api/forms/:id/table, editor-role-gated, would 401) — the "view paired table" link is editor-only anyway, so this simply never renders for them. */
  space?: string;
  /** The raw `.form.md` file, exactly as GET /api/pages/:id (or /api/share/:token) hands it back — parsed here with the same shared/forms/codec.ts the server itself uses. */
  markdown: string;
  /** The fields' options / members for THIS reader (`PageDoc.formChoices`); undefined renders every choice field as a plain input. */
  choices?: Record<string, FormFieldChoices>;
  canEdit: boolean;
  /** Present only for an anonymous share-link guest — forwarded to POST /api/forms/:id/submit. */
  shareToken?: string;
  /** The public site's anonymous reader: the form is shown, but there is nothing to send it with (no session, no share token). */
  submitDisabled?: boolean;
  /** Share view only (it renders outside AuthProvider): the visitor's session — undefined while loading, null when anonymous, else the user id. */
  sessionUserId?: string | null;
}

/** The anonymous-submit refusals the user gets in their own language (FormRenderer maps the code; the server text is English). */
function submitErrorCode(err: ApiError): FormSubmitOutcome['code'] {
  if (err.status === 429) return 'rateLimited';
  if (err.status !== 403) return undefined;
  if (/anonymous submissions/i.test(err.message)) return 'anonymousClosed';
  if (/share token/i.test(err.message)) return 'shareTokenInvalid';
  return undefined;
}

/**
 * Round FORMS — the form's own page (`kind: 'form'`). Deliberately does its
 * OWN parsing of `markdown` (shared/forms/codec.ts, the exact module the
 * server writes with) rather than a dedicated GET /api/forms/:id JSON
 * endpoint — see the round report for why that extra REST surface wasn't
 * worth adding: the generic page routes already hand back the whole file
 * for a table, and a form rides the same "content is `markdown`" contract.
 */
export function FormPageView({ pageId, space, markdown, choices, canEdit, shareToken, submitDisabled, sessionUserId }: FormPageViewProps) {
  const { t } = useTranslation('app');
  const errorText = useApiErrorText();
  const queryClient = useQueryClient();
  const auth = useAuthOptional();
  const userId = auth?.user.id;
  const parsed = useMemo(() => parseFormFile(markdown), [markdown]);
  // An editor who reloaded (or lost the tab) mid-edit lands straight back in
  // the dialog, where a banner offers the unsaved draft — the lost half hour
  // this exists for. Read once on mount; the dialog owns the draft from there.
  const [editing, setEditing] = useState(() => canEdit && !isFormParseError(parsed) && loadBuilderDraft(builderDraftKey(pageId, userId), parsed) !== null);

  // Editor-only: resolves the paired table's page id so "View the
  // table" can link straight to it and so FormDefinitionEditor can create
  // pending fields' columns on Save. Resolved SERVER-side (api.ts's own doc
  // comment) rather than by looking up the form's stored `table` path from
  // here — that path can go stale (a move/slug rename on either side of the
  // pair) and this used to have `retry: false`, so a single stale-path 404
  // stayed broken for the rest of the session; now the server self-heals a
  // stale path via the pair's tree position, and a real failure is retryable
  // (this is a plain GET, so react-query's default retry applies) instead of
  // permanent.
  const tableLink = useQuery({
    queryKey: ['form-table', pageId],
    queryFn: () => api.resolveFormTable(pageId),
    enabled: canEdit,
  });
  const tableLinkErrorText = tableLink.isError ? errorText(tableLink.error) : undefined;

  if (isFormParseError(parsed)) {
    return <div className="p-8 text-sm text-red-600 dark:text-red-400">{t('routes.form.invalid', { message: parsed.message })}</div>;
  }
  const form = parsed;
  // Whose answers these are: a share-link guest (the token), a signed-in user,
  // or nobody in particular. A public site's anonymous reader can't send the
  // form at all, so there is nothing worth keeping for them.
  // A share-link guest (no session) on a form that takes no anonymous answers could only fill it in vain.
  const guestClosed = Boolean(shareToken) && !auth && sessionUserId === null && !form.public;
  const answersKey = submitDisabled || guestClosed ? undefined : answersDraftKey(pageId, shareToken ? `t:${shareToken}` : userId ? `u:${userId}` : 'anon');

  async function handleSubmit(values: Record<string, unknown>): Promise<FormSubmitOutcome> {
    // FormRenderer's local state is intentionally untyped (a checkbox's bool,
    // a number input's string-until-parsed, …) — the server (shared/forms/
    // fields.ts#validateSubmission) is what actually coerces/validates per
    // field kind and is the source of truth; this cast just satisfies
    // SubmitFormBody's narrower wire type.
    const body: SubmitFormBody = { values: values as SubmitFormBody['values'], shareToken };
    try {
      await api.submitForm(pageId, body);
      track('form_submit', { space_slug: space ?? '' });
      return { ok: true };
    } catch (err) {
      if (err instanceof ApiError) {
        const fields = (err.body as { fields?: Record<string, string> } | undefined)?.fields;
        return { ok: false, message: err.message, code: submitErrorCode(err), fieldErrors: fields };
      }
      return { ok: false };
    }
  }

  return (
    <div className="mx-auto w-full max-w-xl p-6">
      {canEdit && (
        <div className="mb-4 flex items-center justify-between gap-3 text-xs">
          {tableLink.data ? (
            <Link to={`/s/${space}/p/${tableLink.data.id}`} className="text-blue-600 hover:underline dark:text-blue-400">
              {t('routes.form.viewTable')}
            </Link>
          ) : (
            <span />
          )}
          <button type="button" onClick={() => setEditing(true)} className="text-neutral-500 hover:underline dark:text-neutral-400">
            {t('routes.form.editDefinition')}
          </button>
        </div>
      )}

      {guestClosed && (
        <p role="status" className="mb-4 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950/30 dark:text-amber-200">
          {t('routes.form.membersOnly')}
        </p>
      )}

      <FormRenderer
        title={form.title}
        description={form.description}
        fields={form.fields}
        choices={choices}
        submitButtonLabel={form.submitButton}
        onSubmit={handleSubmit}
        submitDisabled={submitDisabled || guestClosed}
        draftKey={answersKey}
      />

      {editing && (
        <FormDefinitionEditor
          pageId={pageId}
          form={form}
          tableId={tableLink.data?.id}
          tableError={tableLinkErrorText}
          onClose={() => setEditing(false)}
          onSaved={() => {
            queryClient.invalidateQueries({ queryKey: ['page', pageId] });
            setEditing(false);
          }}
        />
      )}
    </div>
  );
}
