import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Circle, Info, Lightbulb, MessageSquareWarning, OctagonAlert, Square, type LucideIcon } from 'lucide-react';
import { extractHeadings, outlineDepths, HEADING_ID_PREFIX } from '../../markdown/headings';
import { extractNotes, type NoteKind } from '../../markdown/notes';
import { extractTodos, MAX_TODO_ROWS } from '../../markdown/todos';
import { flashReadingNote, flashReadingTodo } from './todoFlash';
import { PanelSection } from './PanelSection';
import '../i18n/register';

/** Fewer headings than this and a table of contents is just noise. */
export const READING_TOC_MIN_HEADINGS = 2;

/** The page's own title repeated as a leading `#` is not an outline entry (same rule as OutlinePanel). */
function tocHeadings(markdown: string, title: string | undefined) {
  const all = extractHeadings(markdown);
  const first = all[0];
  if (first && first.level === 1 && title !== undefined && first.text.trim().toLowerCase() === title.trim().toLowerCase()) return all.slice(1);
  return all;
}

const NOTE_ICONS: Record<NoteKind, LucideIcon> = {
  note: Info,
  tip: Lightbulb,
  important: MessageSquareWarning,
  warning: AlertTriangle,
  caution: OctagonAlert,
  task: Square,
};

/** The TODO row's text without its marker and `@handle` tokens (same as OutlinePanel). */
function todoBody(text: string): string {
  const stripped = text.replace(/^\s*TODO\b[:\s]*/i, '').replace(/(^|\s)@[\p{L}\p{N}_.-]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return stripped || text;
}

const INDENT = ['pl-4', 'pl-7', 'pl-10', 'pl-[52px]'];

/**
 * The outline's rail for surfaces with no session (a share link, a public site): headings only, no notes, tasks or
 * backlink graph, no API calls. Same slugs, indent steps and active-heading rule as OutlinePanel.
 */
function TocList({ headings, onPick, touch }: { headings: ReturnType<typeof tocHeadings>; onPick: () => void; touch?: boolean }) {
  const depths = useMemo(() => outlineDepths(headings), [headings]);
  const [activeSlug, setActiveSlug] = useState<string | null>(null);

  useEffect(() => {
    if (headings.length === 0) return;
    let observer: IntersectionObserver | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const attach = () => {
      const targets = headings.map((h) => document.getElementById(HEADING_ID_PREFIX + h.slug)).filter((el): el is HTMLElement => el !== null);
      if (targets.length === 0) {
        if (attempts++ < 20) retry = setTimeout(attach, 500);
        return;
      }
      const visible = new Set<string>();
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const slug = entry.target.id.slice(HEADING_ID_PREFIX.length);
            if (entry.isIntersecting) visible.add(slug);
            else visible.delete(slug);
          }
          const active = headings.find((h) => visible.has(h.slug));
          if (active) setActiveSlug(active.slug);
        },
        { rootMargin: '0px 0px -70% 0px', threshold: 0 },
      );
      targets.forEach((el) => observer!.observe(el));
    };
    attach();
    return () => {
      if (retry) clearTimeout(retry);
      observer?.disconnect();
    };
  }, [headings]);

  return (
    <ul className="relative flex flex-col gap-px pl-0.5 before:absolute before:top-0.5 before:bottom-0.5 before:left-[5px] before:w-px before:bg-neutral-200 dark:before:bg-neutral-800">
      {headings.map((h, i) => {
        const active = activeSlug === h.slug;
        const depth = depths[i] ?? 0;
        const deep = depth >= 1;
        return (
          <li key={h.slug}>
            <button
              type="button"
              onClick={() => {
                document.getElementById(HEADING_ID_PREFIX + h.slug)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                history.replaceState(null, '', `#${HEADING_ID_PREFIX}${h.slug}`);
                onPick();
              }}
              title={h.text}
              aria-current={active ? 'location' : undefined}
              className={`relative block w-full rounded-[5px] pr-1.5 text-left leading-[1.35] hover:bg-black/[0.045] dark:hover:bg-white/5 ${touch ? 'py-1.5' : 'py-[3px]'} ${INDENT[depth]} ${deep ? 'text-[12.5px]' : 'text-[13px]'} ${
                active
                  ? "font-medium text-neutral-900 before:absolute before:inset-y-1 before:left-0.5 before:w-0.5 before:rounded-sm before:bg-indigo-600 before:content-[''] dark:text-neutral-100 dark:before:bg-indigo-300"
                  : deep
                    ? 'text-neutral-400 hover:text-neutral-900 dark:text-neutral-500 dark:hover:text-neutral-100'
                    : 'text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'
              }`}
            >
              <span className="line-clamp-2">{h.text}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

const ROW = 'flex w-full items-start gap-2 text-left text-[13px] leading-[1.4] text-neutral-700 hover:text-neutral-900 dark:text-neutral-300 dark:hover:text-neutral-100';

/** Outline, Notes (callouts and open checklist items) and TODO sections, read-only and session-free. */
function TocSections({ markdown, title, touch, onPick }: { markdown: string; title?: string; touch?: boolean; onPick: () => void }) {
  const { t } = useTranslation('app');
  const headings = useMemo(() => tocHeadings(markdown, title), [markdown, title]);
  const notes = useMemo(() => extractNotes(markdown).map((entry, index) => ({ entry, index })), [markdown]);
  const todos = useMemo(() => extractTodos(markdown), [markdown]);
  const [outlineOpen, setOutlineOpen] = useState(true);
  const [notesOpen, setNotesOpen] = useState(true);
  const [todosOpen, setTodosOpen] = useState(true);
  const visibleNotes = notes.filter(({ entry }) => !(entry.kind === 'task' && entry.checked));
  const totalTasks = notes.filter(({ entry }) => entry.kind === 'task').length;
  const doneTasks = notes.filter(({ entry }) => entry.kind === 'task' && entry.checked).length;
  const pad = touch ? 'py-1.5' : 'py-[3px]';
  const showOutline = headings.length >= READING_TOC_MIN_HEADINGS;
  return (
    <>
      {showOutline && (
        <PanelSection label={t('outline.label')} count={headings.length} open={outlineOpen} onToggle={() => setOutlineOpen((v) => !v)} toggleTitle={outlineOpen ? t('outline.hide') : t('outline.show')}>
          <TocList headings={headings} touch={touch} onPick={onPick} />
        </PanelSection>
      )}
      {notes.length > 0 && (
        <PanelSection
          label={t('notes.label')}
          count={doneTasks > 0 ? t('notes.tasksDone', { done: doneTasks, total: totalTasks }) : visibleNotes.length}
          open={notesOpen}
          onToggle={() => setNotesOpen((v) => !v)}
          toggleTitle={notesOpen ? t('notes.hide') : t('notes.show')}
        >
          <ul className="flex flex-col gap-2">
            {visibleNotes.map(({ entry, index }) => {
              const Icon = NOTE_ICONS[entry.kind];
              return (
                <li key={index}>
                  <button
                    type="button"
                    title={entry.text}
                    className={`${ROW} ${pad}`}
                    onClick={() => {
                      document.querySelector(`[data-note-index="${index}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                      flashReadingNote(index);
                      onPick();
                    }}
                  >
                    <Icon size={12} className="mt-[3px] shrink-0 text-neutral-400 dark:text-neutral-500" aria-hidden="true" />
                    <span className="line-clamp-2 min-w-0">{entry.text}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </PanelSection>
      )}
      {todos.length > 0 && (
        <PanelSection label={t('todos.label')} count={todos.length} open={todosOpen} onToggle={() => setTodosOpen((v) => !v)} toggleTitle={todosOpen ? t('todos.hide') : t('todos.show')}>
          <ul className="flex flex-col gap-2">
            {todos.slice(0, MAX_TODO_ROWS).map((entry) => (
              <li key={entry.index}>
                <button
                  type="button"
                  title={entry.text}
                  className={`${ROW} ${pad}`}
                  onClick={() => {
                    document.querySelector(`[data-todo-index="${entry.index}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    flashReadingTodo(entry.index);
                    onPick();
                  }}
                >
                  <Circle size={12} className="mt-[3px] shrink-0 text-neutral-400 dark:text-neutral-500" aria-hidden="true" />
                  <span className="line-clamp-2 min-w-0">
                    {todoBody(entry.text)}
                    {entry.assignees.map((handle) => (
                      <span key={handle} className="ml-1 text-[11px] text-indigo-600 dark:text-indigo-300">
                        @{handle}
                      </span>
                    ))}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </PanelSection>
      )}
    </>
  );
}

/**
 * A reading page with its side panel: Outline, Notes and TODO sections. Sticky on the right from ~1100px, folded into
 * a "Outline" disclosure above the text on narrower screens. Renders just `children` when there is nothing to list
 * (fewer than two headings and no notes or TODOs). Place it inside the page's scroll container: `sticky` follows it.
 */
export function ReadingWithToc({ markdown, title, children }: { markdown: string; title?: string; children: ReactNode }) {
  const { t } = useTranslation('app');
  const hasContent = useMemo(
    () => tocHeadings(markdown, title).length >= READING_TOC_MIN_HEADINGS || extractNotes(markdown).length > 0 || extractTodos(markdown).length > 0,
    [markdown, title],
  );
  const [folded, setFolded] = useState<HTMLDetailsElement | null>(null);
  if (!hasContent) return <>{children}</>;
  return (
    <div className="flex items-start">
      <div className="min-w-0 flex-1">
        <details ref={setFolded} className="mx-4 mt-3 rounded-md border border-neutral-200 min-[1100px]:hidden dark:border-neutral-800" data-testid="reading-toc-folded">
          <summary className="cursor-pointer px-3 py-2 text-xs font-medium uppercase tracking-wide text-neutral-500 dark:text-neutral-400">{t('outline.label')}</summary>
          <div className="px-2 pb-2">
            <TocSections markdown={markdown} title={title} touch onPick={() => folded?.removeAttribute('open')} />
          </div>
        </details>
        {children}
      </div>
      <aside aria-label={t('outline.label')} data-testid="reading-toc" className="sticky top-0 hidden max-h-dvh w-60 shrink-0 self-start overflow-y-auto py-6 pr-4 min-[1100px]:block">
        <TocSections markdown={markdown} title={title} onPick={() => {}} />
      </aside>
    </div>
  );
}
