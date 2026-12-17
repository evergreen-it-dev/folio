import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate, matchPath } from 'react-router';
import { useTranslation } from 'react-i18next';
import { Bot, ChevronUp, History, Loader2, MessageCircle, Minus, Plus, Send, Settings, Shield, Square, Wand2, X } from 'lucide-react';
import type { AssistantFeedbackRating, AssistantMessage, AssistantRunMode } from '@shared/contracts';
import { api } from '../api';
import { useAssistantRun } from './runState';
import { runErrorText } from './runError';
import { ApprovalCard, ApprovalOutcomeLine } from './ApprovalCard';
import { runStepParts } from './runStream';
import { useRunElapsed } from './useRunElapsed';
import { useApiErrorText } from '../errorText';
import { useActivePageId, useLocalStorage } from '../hooks';
import { useToast } from '../ui/Toast';
import { Menu } from '../ui/Menu';
import { AssistantSettingsModal } from './AssistantSettingsModal';
import { AssistantMessageContent, AssistantStreamingContent } from './AssistantMessageContent';
import { canEditContent } from '../auth/roles';
import { writingRulesFixMessage, writingRulesLanguageName } from './writingRulesPrompt';
import type { PendingAssistantAsk } from './AssistantHost';
import { AssistantFeedbackButtons, useAssistantFeedback } from './AssistantFeedback';
import { AssistantSurveyCard } from './AssistantSurvey';
import { useAssistantWarm } from './useAssistantWarm';
import { localISODate } from '../journal/dates';
import '../i18n/register';

export interface AssistantPanelProps {
  /**
   * Panel stays mounted while closed (`open` only toggles CSS `hidden`) —
   * historically so a running stream survived, but a run is server-side
   * tracked by AssistantRunProvider now regardless of this panel's
   * mount/open state (see runState.tsx). Kept mounted anyway: cheaper than
   * re-fetching the conversation/settings queries on every toggle.
   */
  open: boolean;
  onClose: () => void;
  /** A request from elsewhere in the app (AssistantHost.ask): sent once the panel is ready, then reported through `onAskHandled`. */
  pendingAsk?: PendingAssistantAsk | null;
  onAskHandled?: (id: number) => void;
}

// sessionStorage (not localStorage): "survive a reload" per the
// brief, deliberately scoped to the tab — a stale conversation id carried
// forever across every future tab/session isn't worth the persistence.
const CONVERSATION_STORAGE_KEY = 'folio:assistant:conversationId';

function readStoredConversationId(): string | null {
  try {
    return sessionStorage.getItem(CONVERSATION_STORAGE_KEY);
  } catch {
    return null;
  }
}

function storeConversationId(id: string | null) {
  try {
    if (id) sessionStorage.setItem(CONVERSATION_STORAGE_KEY, id);
    else sessionStorage.removeItem(CONVERSATION_STORAGE_KEY);
  } catch {
    // Storage full/unavailable (private mode) — state still works in-memory for this session.
  }
}

function segmentClass(active: boolean): string {
  return `flex-1 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
    active
      ? 'bg-white text-neutral-900 shadow-sm dark:bg-neutral-600 dark:text-neutral-50'
      : 'text-neutral-500 hover:text-neutral-700 dark:text-neutral-400 dark:hover:text-neutral-200'
  }`;
}

/**
 * The "Ask AI" chat panel — opened from Sidebar (which owns the open/close
 * state), floating above it bottom-left. Ported from a sibling project's
 * assistant-widget.tsx, trimmed to Folio's slimmer contract: no file
 * attachments, explain mode or element picker — just Ask/Agent + streamed
 * text. Completed assistant replies render as sanitized markdown (see
 * chatMarkdown.ts's own minimal unified pipeline — deliberately not
 * web/src/markdown's <Markdown>, to avoid its mentionable-list fetch firing
 * on every message for a `space`/`pagePath` this panel doesn't really have a
 * stable one of); the in-progress streaming bubble uses the same renderer
 * (AssistantStreamingContent: deferred + memoized, so links are links while the
 * text arrives), and user messages are always plain text.
 *
 * The actual run — starting it, subscribing to its NDJSON events, surviving
 * disconnects/F5/navigation — lives in useAssistantRun() (runState.tsx),
 * shared with the Sidebar button's spinner. This component is purely
 * conversation UI: which conversation is shown, the message list, the
 * composer, and reflecting that hook's live streamText/step/reconnecting.
 */

/**
 * Where the visible sidebar ends (viewport px), or 0 when it's hidden
 * (collapsed on desktop, or the <md drawer). The panel docks just right of
 * it so the page tree stays clickable while the chat is open — the owner
 * navigates page-to-page with the panel up. Measured from the DOM
 * (Sidebar's own width/collapse state lives there) via ResizeObserver, so it
 * follows drag-resize and collapse without prop plumbing across the app.
 */
function useSidebarRightEdge(): number {
  const [edge, setEdge] = useState(0);
  useEffect(() => {
    let observer: ResizeObserver | null = null;
    let observed: Element | null = null;
    const measure = () => {
      const el = document.querySelector('[data-folio-sidebar]');
      if (el !== observed) {
        observer?.disconnect();
        observed = el;
        if (el && typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(measure);
          observer.observe(el);
        }
      }
      if (!el) {
        setEdge(0);
        return;
      }
      const rect = el.getBoundingClientRect();
      // md+ only: the mobile drawer is position:fixed and overlays content.
      const desktop = window.matchMedia('(min-width: 768px)').matches;
      const visible = desktop && rect.width > 0 && getComputedStyle(el).position !== 'fixed';
      setEdge(visible ? Math.round(rect.right) : 0);
    };
    measure();
    window.addEventListener('resize', measure);
    // Sidebar mounts/unmounts with the space route — re-find it after route changes.
    const mo = new MutationObserver(measure);
    mo.observe(document.body, { childList: true, subtree: false });
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
      mo.disconnect();
    };
  }, []);
  return edge;
}

export function AssistantPanel({ open, onClose, pendingAsk = null, onAskHandled }: AssistantPanelProps) {
  const { t, i18n } = useTranslation('app');
  const errorText = useApiErrorText();
  const showToast = useToast();
  const run = useAssistantRun();
  const queryClient = useQueryClient();
  const location = useLocation();
  const navigate = useNavigate();
  const pageId = useActivePageId();
  const currentPath = location.pathname;
  const sidebarEdge = useSidebarRightEdge();
  // Mounted above the route tree (AssistantHost), so the space comes from the
  // URL rather than from a Sidebar prop — null outside /s/<space>/…
  const space = matchPath('/s/:space/*', currentPath)?.params.space ?? matchPath('/s/:space', currentPath)?.params.space ?? null;
  // `.agent` rules indicator (owner spec, 21.09.2026; widened 22.09.2026) —
  // shares the ['spaces'] cache with Sidebar/SpaceSwitcher (no extra
  // request). `agentRules` is present for every MEMBER once the space has
  // any `.agent` pages; only its `path` is admin-only (server/routes.ts's
  // GET /api/spaces) — the render below picks link-vs-plain-text on that.
  const { data: spacesData } = useQuery({ queryKey: ['spaces'], queryFn: api.listSpaces });
  const agentRules = space ? spacesData?.spaces.find((s) => s.slug === space)?.agentRules : undefined;

  const [conversationId, setConversationId] = useState<string | null>(readStoredConversationId);
  const [startNew, setStartNew] = useState(false);
  const [pendingMessages, setPendingMessages] = useState<AssistantMessage[]>([]);
  const [draft, setDraft] = useState('');
  // Owner (17.09): Agent is the default mode — Ask stays one click away. The
  // assistant is mostly asked to CHANGE pages, and starting in Ask meant every
  // such request had to be re-sent after switching.
  // The minimized state is remembered between sessions — like the fact of the panel being open.
  const [minimized, setMinimized] = useLocalStorage('folio:assistant-minimized', false);
  const [runMode, setRunMode] = useState<AssistantRunMode>('agent');
  // Covers the gap between clicking send and run.start()'s POST resolving —
  // run.isRunning only flips once the server has actually accepted the run,
  // so without this the conversation query could refetch (and briefly show
  // stale data) in that window. Mirrors the old code's synchronous
  // setIsRunning(true) before its network call.
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // The conversation that holds a writing-rules check (set by `send`), so its findings can be handed to Agent mode.
  const [writingRulesCheck, setWritingRulesCheck] = useState<{ conversationId: string; pageId: string; title: string } | null>(null);
  // Survey card: `engagedSurveyId` keeps it on screen after the first answer
  // (the server stops reporting the survey as due at once, but the optional
  // comment step and the "Thanks!" line still follow); `finishedSurveyIds`
  // stops it coming back from a stale cached `surveyDue` in the meantime.
  const [engagedSurveyId, setEngagedSurveyId] = useState<string | null>(null);
  const [finishedSurveyIds, setFinishedSurveyIds] = useState<string[]>([]);
  const bottomRef = useRef<HTMLDivElement>(null);
  const busy = run.isRunning || isSubmitting;

  // Per space: a space admin's shared key (source 'space') exists only while the chat is opened in that space.
  const settings = useQuery({ queryKey: ['assistant', 'settings', space], queryFn: () => api.getAssistantSettings(space) });
  const conversation = useQuery({
    queryKey: ['assistant', 'chat', conversationId ?? 'latest'],
    queryFn: () => api.getAssistantConversation(conversationId),
    // Stays enabled during a run: after F5 the saved user question must show
    // above the live stream (the run hook invalidates it again on complete).
    enabled: !isSubmitting,
  });
  const conversations = useQuery({ queryKey: ['assistant', 'conversations'], queryFn: api.listAssistantConversations });

  // Tells the run hook whether it's OK to toast "finished" — only while this
  // panel isn't visible (open prop only toggles CSS `hidden`, panel itself
  // stays mounted, so this must track `open`, not mount/unmount).
  useEffect(() => {
    run.setPanelOpen(open);
    return () => run.setPanelOpen(false);
    // run.setPanelOpen is stable (useCallback, [] deps in runState.tsx) — `run` itself
    // is a fresh object every provider render, so depending on it would refire every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, run.setPanelOpen]);

  // A run started elsewhere in this app instance (F5 reconnect via
  // AssistantRunProvider's mount effect, or a run started before this
  // conversation was selected) may belong to a different conversation than
  // the one currently shown — follow it so the live text lands somewhere visible.
  useEffect(() => {
    const runConversationId = run.activeRun?.conversationId;
    if (runConversationId && runConversationId !== conversationId) {
      setStartNew(false);
      setConversationId(runConversationId);
      storeConversationId(runConversationId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.activeRun?.conversationId]);

  // A run's finished message, applied optimistically the instant it lands
  // (deduped by id below) rather than waiting for the invalidated query's
  // refetch — see runState.tsx's `lastMessage` doc comment.
  useEffect(() => {
    const message = run.lastMessage;
    if (!message) return;
    setPendingMessages((current) => (current.some((m) => m.id === message.id) ? current : [...current, message]));
  }, [run.lastMessage]);

  // Once the invalidated conversation query has actually refetched, its
  // `messages` is the authoritative list — drop the optimistic overlay.
  useEffect(() => {
    setPendingMessages([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversation.dataUpdatedAt]);

  useEffect(() => {
    if (!open) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [pendingMessages, conversation.data?.messages, run.isRunning, run.streamText]);

  // `apiKeyConfigured` is "a run resolves a route" (the server uses the same resolution as a run, so a Claude-only user is ready
  // without the Cursor key); a provider that is merely connected is not enough: it may be unusable for the chosen model or site.
  const ready = Boolean(settings.data && settings.data.runtimeAvailable && settings.data.apiKeyConfigured);
  const storedMessages = startNew ? [] : (conversation.data?.messages ?? []);
  const messages = useMemo(() => [...storedMessages, ...pendingMessages], [storedMessages, pendingMessages]);
  const activeConversationId = conversationId ?? conversation.data?.conversationId ?? null;
  // An open conversation keeps its own model; the "via host" line follows that route, not the model selected in settings.
  const chatModelDiffers = Boolean(!startNew && conversation.data?.conversationId && conversation.data.model && settings.data?.model && conversation.data.model !== settings.data.model);
  const ownRoute = !startNew && conversation.data?.conversationId && conversation.data.model;
  const routeModel = ownRoute ? conversation.data?.routeModel : settings.data?.routeModel;
  const routeHost = ownRoute ? conversation.data?.endpointHost : settings.data?.endpointHost;
  // The panel became visible or its conversation changed: let the server get ready (no model call; useAssistantWarm.ts).
  useAssistantWarm({ open, ready, conversationId: startNew ? null : activeConversationId, runMode, space, pageId: pageId ?? null, currentPath });
  const dueSurveyId = conversation.data?.surveyDue?.afterMessageId ?? null;
  // Only for the latest answer: a cached `surveyDue` from before a newer message must not resurface.
  const surveyId =
    engagedSurveyId ?? (dueSurveyId && !finishedSurveyIds.includes(dueSurveyId) && messages[messages.length - 1]?.id === dueSurveyId ? dueSurveyId : null);
  const surveyConversationId = startNew ? null : activeConversationId;
  const showSurvey = Boolean(surveyId && surveyConversationId && !busy);
  // Ratings of messages kept in local state (a just-finished run's answer, shown until the refetch lands).
  const feedback = useAssistantFeedback((messageId, rating) =>
    setPendingMessages((current) => current.map((m) => (m.id === messageId ? { ...m, feedback: rating } : m))),
  );

  function rate(message: AssistantMessage, rating: AssistantFeedbackRating | null) {
    feedback.mutate({ messageId: message.id, rating, previous: message.feedback ?? null });
  }
  const runElapsed = useRunElapsed(run.isRunning, run.step, run.streamText);
  const status = runStepParts(t, run.step, runElapsed);

  function newConversation() {
    if (busy) return;
    setStartNew(true);
    setConversationId(null);
    storeConversationId(null);
    setPendingMessages([]);
    setEngagedSurveyId(null);
    setDraft('');
  }

  function selectConversation(id: string) {
    if (busy) return;
    setStartNew(false);
    setConversationId(id);
    storeConversationId(id);
    setPendingMessages([]);
    setEngagedSurveyId(null);
  }

  async function stop() {
    const partial = run.streamText;
    if (partial.trim()) {
      setPendingMessages((current) => [
        ...current,
        { id: `optimistic-stopped-${Date.now()}`, role: 'assistant', content: partial, createdAt: new Date().toISOString() },
      ]);
    }
    await run.stop();
  }

  /**
   * Sends `message` as a run. `fresh` starts a new conversation (a check of one page should not be tangled with
   * an old chat); `check` remembers that this conversation holds a writing-rules check, for "Fix with Agent".
   */
  async function send(message: string, mode: AssistantRunMode, opts: { fresh?: boolean; displayMessage?: string; check?: { pageId: string; title: string } } = {}): Promise<boolean> {
    const fresh = opts.fresh ?? startNew;
    const now = new Date().toISOString();
    const optimistic: AssistantMessage = { id: `optimistic-${Date.now()}`, role: 'user', content: opts.displayMessage ?? message, createdAt: now };
    if (fresh) {
      setPendingMessages([optimistic]);
      setEngagedSurveyId(null);
      setStartNew(true);
    } else {
      setPendingMessages((current) => [...current, optimistic]);
    }
    setRunMode(mode);
    setIsSubmitting(true);
    try {
      const res = await run.start({
        message,
        ...(opts.displayMessage ? { displayMessage: opts.displayMessage } : {}),
        runMode: mode,
        conversationId: fresh ? null : activeConversationId,
        startNew: fresh,
        currentPath,
        localDate: localISODate(),
        space,
        pageId: pageId ?? null,
      });
      setStartNew(false);
      setConversationId(res.conversationId);
      storeConversationId(res.conversationId);
      setWritingRulesCheck(opts.check ? { conversationId: res.conversationId, ...opts.check } : null);
      return true;
    } catch (error) {
      // The run never started server-side — drop the optimistic bubble, it was never sent.
      setPendingMessages((current) => current.filter((m) => m.id !== optimistic.id));
      showToast(errorText(error, 'assistant.chat.sendFailed'));
      return false;
    } finally {
      setIsSubmitting(false);
    }
  }

  async function submit() {
    const message = draft.trim();
    if (!message || busy || !ready) return;
    setDraft('');
    await send(message, runMode);
  }

  // A request from elsewhere in the app (the page header's "Check against writing rules"): sent as soon as the
  // key is known to work and nothing is running; dropped (with a hint) when it can't be.
  useEffect(() => {
    if (!pendingAsk || settings.isLoading) return;
    if (!ready) {
      onAskHandled?.(pendingAsk.id); // the panel already explains how to configure the assistant
      return;
    }
    if (busy) {
      showToast(t('assistant.writingRules.busy'));
      onAskHandled?.(pendingAsk.id);
      return;
    }
    onAskHandled?.(pendingAsk.id);
    setDraft('');
    void send(pendingAsk.message, pendingAsk.runMode, { fresh: pendingAsk.startNew, displayMessage: pendingAsk.displayMessage, check: pendingAsk.writingRulesCheck });
    // `send` is re-created every render; the request id is what makes this run once per request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingAsk?.id, settings.isLoading, ready]);

  // "Fix with Agent" under the findings of a writing-rules check: only right after that conversation's last answer,
  // only when the answer lists findings, only for someone who may edit the page.
  const lastMessage = messages[messages.length - 1];
  const myRole = space ? spacesData?.spaces.find((s) => s.slug === space)?.myRole : undefined;
  const canFix =
    writingRulesCheck !== null &&
    writingRulesCheck.conversationId === activeConversationId &&
    !busy &&
    lastMessage?.role === 'assistant' &&
    /^###\s+\d+\./m.test(lastMessage.content) &&
    canEditContent(myRole);

  async function fixWithAgent() {
    if (!writingRulesCheck || busy) return;
    const { pageId: checkedPageId, title } = writingRulesCheck;
    await send(writingRulesFixMessage({ pageId: checkedPageId, title, uiLanguage: writingRulesLanguageName(i18n.resolvedLanguage ?? i18n.language) }), 'agent', { fresh: false, displayMessage: t('assistant.writingRules.fixDisplay') });
  }

  return (
    <section
      role="dialog"
      aria-label={t('assistant.chat.title')}
      data-report-exclude=""
      hidden={!open}
      // Owner (17.09): the panel is on the right and can be minimized.
      // Minimizing is a crop to the height of the header, NOT unmounting: the
      // conversation, an unfinished run and unsent text stay in place, and
      // expanding brings everything back as it was.
      className={`ph-no-capture fixed bottom-14 right-2 z-[70] flex w-[440px] max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-xl border border-neutral-200 bg-white shadow-2xl max-md:inset-x-2 max-md:bottom-2 max-md:w-auto md:bottom-2 dark:border-neutral-700 dark:bg-neutral-900 ${
        minimized ? 'h-[52px]' : 'h-[min(88vh,960px)] max-md:h-[min(70vh,720px)]'
      }`}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-neutral-200 px-3 py-2.5 dark:border-neutral-800">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-neutral-100 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">
          <Bot size={16} aria-hidden="true" />
        </span>
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-neutral-900 dark:text-neutral-100">{t('assistant.chat.title')}</h2>
        <button
          type="button"
          onClick={newConversation}
          disabled={busy}
          aria-label={t('assistant.chat.new')}
          title={t('assistant.chat.new')}
          className="shrink-0 rounded p-1.5 text-neutral-500 hover:bg-neutral-100 disabled:opacity-40 dark:hover:bg-neutral-800"
        >
          <Plus size={15} />
        </button>
        <Menu trigger={<History size={15} />} triggerLabel={t('assistant.chat.history')} align="right" className="w-auto shrink-0">
          {(close) => (
            <div className="max-h-80 w-64 overflow-y-auto">
              {conversations.isLoading && <p className="px-2.5 py-3 text-xs text-neutral-400">{t('ui.loading')}</p>}
              {!conversations.isLoading && (conversations.data?.items.length ?? 0) === 0 && (
                <p className="px-2.5 py-3 text-xs text-neutral-400">{t('assistant.chat.noHistory')}</p>
              )}
              {conversations.data?.items.map((item) => (
                <button
                  key={item.conversationId}
                  type="button"
                  onClick={() => {
                    selectConversation(item.conversationId);
                    close();
                  }}
                  className={`block w-full truncate rounded-md px-2.5 py-1.5 text-left text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 ${
                    activeConversationId === item.conversationId ? 'bg-neutral-100 dark:bg-neutral-800' : ''
                  }`}
                >
                  {item.title || t('assistant.chat.untitled')}
                </button>
              ))}
            </div>
          )}
        </Menu>
        <button
          type="button"
          onClick={() => setMinimized((v) => !v)}
          aria-label={minimized ? t('assistant.chat.expand') : t('assistant.chat.minimize')}
          title={minimized ? t('assistant.chat.expand') : t('assistant.chat.minimize')}
          className="shrink-0 rounded p-1.5 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          {minimized ? <ChevronUp size={15} /> : <Minus size={15} />}
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('assistant.chat.close')}
          className="shrink-0 rounded p-1.5 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          <X size={15} />
        </button>
      </div>

      {settings.isLoading ? (
        <div className="flex flex-1 items-center justify-center">
          <Loader2 className="h-5 w-5 animate-spin text-neutral-400" />
        </div>
      ) : !ready ? (
        <div className="m-3 rounded-lg border border-neutral-200 bg-neutral-50 p-3 text-sm dark:border-neutral-700 dark:bg-neutral-800/60">
          <p className="font-medium text-neutral-900 dark:text-neutral-100">{t('assistant.chat.notConfiguredTitle')}</p>
          <p className="mt-1 text-neutral-500 dark:text-neutral-400">{t('assistant.chat.notConfiguredDescription')}</p>
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="mt-2.5 flex items-center gap-1.5 rounded-md bg-neutral-900 px-3 py-1.5 text-sm text-white dark:bg-white dark:text-neutral-900"
          >
            <Settings size={14} />
            {t('assistant.chat.openSettings')}
          </button>
        </div>
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
            <div className="flex flex-col gap-2.5">
              {conversation.isLoading && messages.length === 0 && (
                <div className="flex justify-center py-8">
                  <Loader2 className="h-5 w-5 animate-spin text-neutral-400" />
                </div>
              )}
              {!conversation.isLoading && messages.length === 0 && (
                <div className="py-10 text-center">
                  <MessageCircle className="mx-auto h-7 w-7 text-neutral-300 dark:text-neutral-600" />
                  <p className="mt-2 text-sm text-neutral-500 dark:text-neutral-400">{t('assistant.chat.emptyTitle')}</p>
                </div>
              )}
              {messages.map((message, index) => {
                if (message.role === 'user') {
                  return (
                    <div
                      key={message.id}
                      className="ml-auto max-w-[88%] whitespace-pre-wrap rounded-xl bg-neutral-900 px-3 py-2 text-sm text-white dark:bg-neutral-100 dark:text-neutral-900"
                    >
                      {message.content}
                    </div>
                  );
                }
                // An optimistic bubble (a stopped run's partial text) has no server id yet — nothing to rate.
                const rateable = !message.id.startsWith('optimistic-');
                return (
                  <div key={message.id} className="group/msg mr-auto flex max-w-[88%] flex-col items-start gap-0.5">
                    <div className="rounded-xl border border-neutral-200 bg-neutral-50 px-3 py-2 text-sm text-neutral-800 dark:border-neutral-700 dark:bg-neutral-800/60 dark:text-neutral-100">
                      <AssistantMessageContent text={message.content} />
                    </div>
                    {(run.finishedApprovals?.[message.id] ?? []).map((approval) => (
                      <ApprovalOutcomeLine key={approval.approvalId} approval={approval} />
                    ))}
                    {rateable && !run.isRunning && (
                      <AssistantFeedbackButtons
                        rating={message.feedback ?? null}
                        onRate={(rating) => rate(message, rating)}
                        alwaysVisible={index === messages.length - 1}
                      />
                    )}
                    {canFix && index === messages.length - 1 && (
                      <button
                        type="button"
                        onClick={() => void fixWithAgent()}
                        title={t('assistant.writingRules.fixHint')}
                        className="mt-1 flex items-center gap-1.5 rounded-md border border-neutral-300 px-2.5 py-1 text-xs font-medium text-neutral-700 hover:bg-neutral-100 dark:border-neutral-600 dark:text-neutral-200 dark:hover:bg-neutral-800"
                      >
                        <Wand2 size={12} aria-hidden="true" />
                        {t('assistant.writingRules.fix')}
                      </button>
                    )}
                  </div>
                );
              })}
              {!run.isRunning && run.runError && !startNew && run.runError.conversationId === activeConversationId && (
                <div role="alert" className="mr-auto max-w-[88%] rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200">
                  {runErrorText(t, run.runError)}
                </div>
              )}
              {run.isRunning && (
                <div className="mr-auto max-w-[88%] rounded-xl border border-neutral-200 bg-neutral-50 px-3 py-2 text-sm dark:border-neutral-700 dark:bg-neutral-800/60">
                  {run.activeRun && (run.approvals ?? []).map((approval) => <ApprovalCard key={approval.approvalId} runId={run.activeRun!.runId} approval={approval} />)}
                  {run.streamText && <AssistantStreamingContent text={run.streamText} className="text-neutral-800 dark:text-neutral-100" />}
                  <div
                    className={`flex items-center gap-2 text-xs text-neutral-500 dark:text-neutral-400 ${
                      run.streamText ? 'mt-2 border-t border-neutral-200 pt-2 dark:border-neutral-700' : ''
                    }`}
                  >
                    <Loader2 className={`h-3.5 w-3.5 shrink-0 animate-spin ${run.reconnecting ? 'text-amber-500' : ''}`} />
                    <span className="min-w-0 truncate">{run.reconnecting ? t('assistant.chat.reconnecting') : status.text}</span>
                    {!run.reconnecting && status.elapsed ? <span className="shrink-0 tabular-nums">· {status.elapsed}</span> : null}
                    <span className="flex-1" />
                    <button
                      type="button"
                      onClick={() => void stop()}
                      className="flex shrink-0 items-center gap-1 rounded-md border border-neutral-300 px-2 py-1 text-xs hover:bg-neutral-100 dark:border-neutral-600 dark:hover:bg-neutral-700"
                    >
                      <Square size={11} className="fill-current" />
                      {t('assistant.chat.stop')}
                    </button>
                  </div>
                </div>
              )}
              {showSurvey && surveyId && surveyConversationId && (
                <AssistantSurveyCard
                  key={surveyId}
                  conversationId={surveyConversationId}
                  afterMessageId={surveyId}
                  onEngaged={() => {
                    setEngagedSurveyId(surveyId);
                    void queryClient.invalidateQueries({ queryKey: ['assistant', 'chat'] });
                  }}
                  onFinished={() => {
                    setEngagedSurveyId(null);
                    setFinishedSurveyIds((ids) => [...ids, surveyId]);
                  }}
                />
              )}
              <div ref={bottomRef} />
            </div>
          </div>

          {/* `.agent` rules indicator (widened 22.09.2026 — owner report: a
              viewer had no sign that space rules even exist). Shown to EVERY
              member once `used` is true — the server sends `used`/`pages` to
              anyone, but only includes `path` for whoever can actually open
              the section (space/instance admin; see shared/contracts.ts's
              SpaceInfo.agentRules). With a `path`: a clickable link, same as
              before. Without one: plain text with a tooltip explaining what
              it means, since there's nowhere for a non-admin to navigate to —
              `.agent` pages stay invisible to them everywhere else. */}
          {agentRules?.used &&
            (agentRules.path ? (
              <div className="shrink-0 border-t border-neutral-200 px-2.5 py-1.5 dark:border-neutral-800">
                <button
                  type="button"
                  onClick={() => navigate(`/s/${space}/d/${agentRules.path}`)}
                  className="flex items-center gap-1.5 text-xs text-neutral-400 hover:text-neutral-600 dark:text-neutral-500 dark:hover:text-neutral-300"
                >
                  <Shield size={12} aria-hidden="true" />
                  {t('assistant.chat.agentRules', { count: agentRules.pages })}
                </button>
              </div>
            ) : (
              <div className="shrink-0 border-t border-neutral-200 px-2.5 py-1.5 dark:border-neutral-800">
                <span
                  className="flex items-center gap-1.5 text-xs text-neutral-400 dark:text-neutral-500"
                  title={t('assistant.chat.agentRulesHint')}
                >
                  <Shield size={12} aria-hidden="true" />
                  {t('assistant.chat.agentRules', { count: agentRules.pages })}
                </span>
              </div>
            ))}

          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
            className="shrink-0 border-t border-neutral-200 p-2.5 dark:border-neutral-800"
          >
            <div className="mb-2 flex items-center gap-2">
              <div className="flex gap-0.5 rounded-md bg-neutral-100 p-0.5 dark:bg-neutral-800">
                <button
                  type="button"
                  disabled={busy}
                  title={t('assistant.chat.modeHints.ask')}
                  onClick={() => setRunMode('ask')}
                  className={segmentClass(runMode === 'ask')}
                >
                  {t('assistant.chat.modes.ask')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  title={t('assistant.chat.modeHints.agent')}
                  onClick={() => setRunMode('agent')}
                  className={segmentClass(runMode === 'agent')}
                >
                  {t('assistant.chat.modes.agent')}
                </button>
              </div>
              <span className="ml-auto truncate text-[11px] text-neutral-400">{t(`assistant.chat.modeHints.${runMode}`)}</span>
            </div>
            {routeHost && (
              <p className="mb-2 truncate text-[11px] text-neutral-400" title={t('assistant.chat.routeViaHint')}>
                {t('assistant.chat.routeVia', { model: routeModel ?? '', host: routeHost })}
              </p>
            )}
            {chatModelDiffers && (
              <p className="mb-2 text-[11px] text-neutral-500 dark:text-neutral-400">
                {t('assistant.chat.modelDiffers', { current: conversation.data?.routeModel ?? conversation.data?.model ?? '', selected: settings.data?.routeModel ?? settings.data?.model ?? '' })}
              </p>
            )}
            <div className="flex items-end gap-2">
              <textarea
                rows={2}
                value={draft}
                disabled={busy}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void submit();
                  }
                }}
                placeholder={t('assistant.chat.placeholder')}
                aria-label={t('assistant.chat.placeholder')}
                className="min-h-16 max-h-40 flex-1 resize-none rounded-lg border border-neutral-300 bg-white px-2.5 py-2 text-sm outline-none focus:border-neutral-500 disabled:opacity-60 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
              />
              <button
                type="submit"
                disabled={!draft.trim() || busy}
                aria-label={t('assistant.chat.send')}
                title={t('assistant.chat.send')}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-neutral-900 text-white disabled:opacity-40 dark:bg-white dark:text-neutral-900"
              >
                <Send size={15} />
              </button>
            </div>
            <p className="mt-1.5 text-[11px] leading-tight text-neutral-400 dark:text-neutral-500">{t('assistant.chat.privacyNote')}</p>
          </form>
        </>
      )}

      {settingsOpen && <AssistantSettingsModal space={space} onClose={() => setSettingsOpen(false)} />}
    </section>
  );
}
