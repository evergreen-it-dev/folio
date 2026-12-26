import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, Loader2, ShieldQuestion } from 'lucide-react';
import type { AssistantApprovalDecision } from '@shared/contracts';
import { api, ApiError } from '../api';
import type { RunApproval } from './runStream';
import '../i18n/register';

/** "9:05": minutes and seconds left, never below zero. */
export function formatTimeLeft(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * A delete the assistant wants to make and waits for an answer to (hardened models in Agent mode). Shows the tool,
 * the arguments (collapsed), the time left and Allow / Deny. Once the run reports `approval_resolved`, or the server
 * answers 409, the buttons give way to the outcome. The state lives in the run's events, so a reconnect shows it again.
 */
export function ApprovalCard({ runId, approval }: { runId: string; approval: RunApproval }) {
  const { t } = useTranslation('app');
  const [now, setNow] = useState(() => Date.now());
  const [open, setOpen] = useState(false);
  const [posting, setPosting] = useState<AssistantApprovalDecision | null>(null);
  const [failed, setFailed] = useState(false);
  const [alreadyAnswered, setAlreadyAnswered] = useState(false);
  const expiresMs = Date.parse(approval.expiresAt);
  const left = expiresMs - now;
  const pending = approval.decision === null && !alreadyAnswered;
  const sectionRef = useRef<HTMLElement>(null);
  const allowRef = useRef<HTMLButtonElement>(null);

  // A new request lands below the fold of a long thread: bring it into view, and offer the keyboard to Allow
  // unless the person is typing (the input keeps focus).
  useEffect(() => {
    if (!pending) return;
    const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    sectionRef.current?.scrollIntoView?.({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
    const active = document.activeElement;
    const typing = active instanceof HTMLElement && (active.matches('input, textarea, select') || active.isContentEditable);
    if (!typing) allowRef.current?.focus({ preventScroll: true });
    // Once per card: it mounts when the request arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!pending) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pending]);

  async function decide(decision: AssistantApprovalDecision) {
    setPosting(decision);
    setFailed(false);
    try {
      await api.decideAssistantApproval(runId, approval.approvalId, decision);
      // The outcome itself arrives as `approval_resolved` on the run's stream.
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) setAlreadyAnswered(true);
      else setFailed(true);
    } finally {
      setPosting(null);
    }
  }

  // A list argument is summarised on the first line ("rowIds: 3412 items"), above the JSON.
  const [firstLine = '', ...restLines] = approval.argsPreview.split('\n');
  const listSummary = restLines.length > 0 && /^[^{[\n,:]{1,80}: \d+ items(, [^{[\n,:]{1,80}: \d+ items)*$/.test(firstLine) ? firstLine : null;

  let outcome: string | null = null;
  if (approval.decision === 'allow') outcome = t('assistant.approval.allowed');
  else if (approval.decision === 'deny') outcome = left <= 0 ? t('assistant.approval.expired') : t('assistant.approval.denied');
  else if (alreadyAnswered) outcome = left <= 0 ? t('assistant.approval.expired') : t('assistant.approval.answered');

  return (
    <section
      ref={sectionRef}
      aria-label={t('assistant.approval.title')}
      className="mb-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
    >
      <h4 className="flex items-center gap-1.5 font-medium">
        <ShieldQuestion size={14} className="shrink-0" aria-hidden="true" />
        {t('assistant.approval.title')}
      </h4>
      <p className="mt-1 break-all text-xs">{t('assistant.approval.tool', { tool: approval.tool })}</p>
      {listSummary && <p className="mt-1 break-all text-xs font-medium">{listSummary}</p>}
      {approval.argsTruncated && (
        <p role="note" className="mt-1 text-xs font-medium text-red-700 dark:text-red-300">
          {t('assistant.approval.truncated')}
        </p>
      )}
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="mt-1 flex items-center gap-1 rounded text-xs font-medium underline-offset-2 hover:underline"
      >
        {open ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
        {t('assistant.approval.details')}
      </button>
      {open && (
        <pre tabIndex={0} className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-md bg-white/70 p-2 font-mono text-xs text-neutral-800 dark:bg-neutral-900/60 dark:text-neutral-200">
          {approval.argsPreview}
        </pre>
      )}
      {outcome ? (
        <p role="status" className="mt-2 text-xs font-medium">
          {outcome}
        </p>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button
            ref={allowRef}
            type="button"
            onClick={() => void decide('allow')}
            disabled={posting !== null}
            className="flex items-center gap-1.5 rounded-md bg-neutral-900 px-3 py-1 text-xs text-white disabled:opacity-50 dark:bg-white dark:text-neutral-900"
          >
            {posting === 'allow' && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
            {t('assistant.approval.allow')}
          </button>
          <button
            type="button"
            onClick={() => void decide('deny')}
            disabled={posting !== null}
            className="flex items-center gap-1.5 rounded-md border border-neutral-300 bg-white px-3 py-1 text-xs text-neutral-800 hover:bg-neutral-100 disabled:opacity-50 dark:border-neutral-600 dark:bg-neutral-800 dark:text-neutral-100 dark:hover:bg-neutral-700"
          >
            {posting === 'deny' && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
            {t('assistant.approval.deny')}
          </button>
          <span className="text-xs tabular-nums">{t('assistant.approval.timeLeft', { time: formatTimeLeft(left) })}</span>
          {failed && (
            <span role="alert" className="w-full text-xs text-red-600 dark:text-red-400">
              {t('assistant.approval.failed')}
            </span>
          )}
        </div>
      )}
    </section>
  );
}

export type ApprovalOutcomeKind = 'allowed' | 'denied' | 'expired';

/** How an approval ended once its run is over; one still pending then never got an answer, so it counts as expired. */
export function approvalOutcomeKind(approval: RunApproval): ApprovalOutcomeKind {
  if (approval.decision === 'allow') return 'allowed';
  if (approval.decision === 'deny') {
    const expiresMs = Date.parse(approval.expiresAt);
    return approval.resolvedAt !== undefined && approval.resolvedAt >= expiresMs - 1000 ? 'expired' : 'denied';
  }
  return 'expired';
}

/** "rowIds: 2 items" on the first line of the preview becomes "rows: 2"; any other list becomes "items: N". */
function countSuffix(argsPreview: string): { kind: 'rows' | 'items'; n: string } | null {
  const first = argsPreview.split('\n')[0] ?? '';
  const match = /^(\w{1,40}): (\d+) items/.exec(first);
  if (!match) return null;
  return { kind: match[1] === 'rowIds' ? 'rows' : 'items', n: match[2]! };
}

/** A compact line under the assistant message that remembers what happened to a delete request after the run ended. */
export function ApprovalOutcomeLine({ approval }: { approval: RunApproval }) {
  const { t } = useTranslation('app');
  const kind = approvalOutcomeKind(approval);
  const count = countSuffix(approval.argsPreview);
  const countText = count ? ` (${t(count.kind === 'rows' ? 'assistant.approval.outcomeRows' : 'assistant.approval.outcomeItems', { n: count.n })})` : '';
  return (
    <p role="note" className="mt-0.5 break-all px-1 text-xs text-neutral-500 dark:text-neutral-400">
      {t(`assistant.approval.outcome.${kind}`, { tool: approval.tool })}
      {countText}
    </p>
  );
}
