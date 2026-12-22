/**
 * `@mentions` — the `@` picker and the pill decoration.
 *
 * Documents store @username or @Full Name. Highlight only entries from
 * the current space directory.
 *
 * The pure half (token boundaries, code-context filtering, ranking) is kept
 * free of CodeMirror's view layer so it can be unit-tested in plain node.
 */
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { StateEffect, type Extension } from '@codemirror/state';
import {
  Decoration,
  ViewPlugin,
  type DecorationSet,
  type EditorView,
  type ViewUpdate,
} from '@codemirror/view';
import type { Tree } from '@lezer/common';
import type { MentionableUser } from '@shared/contracts';
import { BLOCKED_BEFORE, findDisplayMentions } from '@shared/mentions';
import { t } from './i18n';
import { fuzzyScore } from './fuzzy';
import type { IconName } from './icons';
import type { DocText, Span } from './live-decorations';
import { pageContextFacet } from './live-preview';
import { ensureMentionIndex, mentionIndex, mentionName, onMentionsLoaded } from './mention-index';

// The token rules live in shared/mentions.ts (also used by reading mode); re-exported for callers.
export { MAX_HANDLE, MIN_HANDLE, findMentionTokens, type MentionToken } from '@shared/mentions';

/** What the author may have typed after `@` while the palette is open. */
const QUERY_CHARS = /^[\p{L}\p{M}\p{N}._'’ʼ-]+(?: [\p{L}\p{M}\p{N}._'’ʼ-]+)* ?$/u;

/* ------------------------------------------------------------ decorating -- */

/**
 * Node names a mention may not be highlighted inside. Code is the important
 * one (`` `@types/node` `` is not a person), link destinations and raw HTML
 * come along because a pill over a URL or an attribute would be nonsense.
 */
export const CODE_NODES = new Set([
  'InlineCode',
  'FencedCode',
  'CodeBlock',
  'CodeText',
  'Comment',
  'CommentBlock',
  'HTMLBlock',
  'HTMLTag',
  'URL',
]);

export interface MentionSpec extends Span {
  handle: string;
  /** Full name, shown as the pill's title. */
  name: string;
}

export interface MentionScan {
  doc: DocText;
  tree: Tree;
  /** Ranges to scan — the viewport, in the running editor. */
  ranges: readonly Span[];
  /** Display name for a known handle; undefined leaves the text plain. */
  lookup: (handle: string) => string | undefined;
}

/** Ranges of `tree` within [from, to] that a mention must not be drawn inside. */
function codeRanges(tree: Tree, from: number, to: number): Span[] {
  const spans: Span[] = [];
  tree.iterate({
    from,
    to,
    enter: (node) => {
      if (!CODE_NODES.has(node.name)) return true;
      spans.push({ from: node.from, to: node.to });
      return false;
    },
  });
  return spans;
}

const overlaps = (spans: readonly Span[], from: number, to: number): boolean =>
  spans.some((span) => span.from < to && span.to > from);

/**
 * Mentions to draw: every known handle in the scanned ranges, minus the ones
 * sitting in code, links or raw HTML. Line by line, so a token can never be
 * split by a range boundary.
 */
export function computeMentionSpecs({ doc, tree, ranges, lookup }: MentionScan): MentionSpec[] {
  const specs: MentionSpec[] = [];
  const seen = new Set<number>();

  for (const range of ranges) {
    const skip = codeRanges(tree, range.from, range.to);
    const first = doc.lineAt(range.from).number;
    const last = doc.lineAt(range.to).number;
    for (let n = first; n <= last; n++) {
      const line = doc.line(n);
      for (const token of findDisplayMentions(line.text, lookup)) {
        const from = line.from + token.from;
        const to = line.from + token.to;
        if (seen.has(from)) continue;
        if (overlaps(skip, from, to)) continue;
        const name = lookup(token.handle);
        if (name === undefined) continue; // unknown handle: plain text, as stored
        seen.add(from);
        specs.push({ from, to, handle: token.handle, name });
      }
    }
  }

  return specs;
}

/* ------------------------------------------------------------- ranking -- */

/** Matching the handle too makes "@ann" work, but never outranks a name hit. */
const HANDLE_PENALTY = 25;

export interface RankedMention extends MentionableUser {
  score: number;
}

export function rankMentions(
  query: string,
  users: readonly MentionableUser[],
  limit = users.length,
): RankedMention[] {
  const ranked: RankedMention[] = [];
  for (const user of users) {
    const byName = fuzzyScore(query, user.name);
    const byHandle = byName === null ? fuzzyScore(query, user.username) : null;
    const score = byName ?? (byHandle === null ? null : byHandle - HANDLE_PENALTY);
    if (score !== null) ranked.push({ ...user, score });
  }
  ranked.sort(
    (a, b) => b.score - a.score || a.name.length - b.name.length || a.name.localeCompare(b.name),
  );
  return ranked.slice(0, limit);
}

/* ---------------------------------------------------------- completion -- */

export interface MentionQuery {
  /** Offset of the `@`. */
  at: number;
  query: string;
}

/**
 * An open `@query` before the caret, or null when this `@` is part of a word
 * or an address. Same boundary rule as the decoration, so what lights up is
 * exactly what the palette would have written.
 */
export function findMentionQuery(before: string): MentionQuery | null {
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  if (at > 0 && BLOCKED_BEFORE.test(before[at - 1])) return null;
  const query = before.slice(at + 1);
  if (query.length > 80 || (query && !QUERY_CHARS.test(query))) return null;
  return { at, query };
}

/** What a pick writes: plain text, never a hidden syntax. */
export function mentionText(user: Pick<MentionableUser, 'username'> & { name?: string }): string {
  return `@${user.username || user.name}`;
}

interface MentionCompletion extends Completion {
  folio?: { icon: IconName; description?: string };
}

/** Typing `@` offers the people this space can mention. */
export async function mentionCompletions(
  context: CompletionContext,
): Promise<CompletionResult | null> {
  const line = context.state.doc.lineAt(context.pos);
  const found = findMentionQuery(line.text.slice(0, context.pos - line.from));
  if (!found) return null;

  const { space, shareToken } = context.state.facet(pageContextFacet);
  if (!space) return null;
  // A share-link guest has no session, and GET /api/spaces/:space/mentionable
  // needs viewer+ — offering the palette would just 401. Same reasoning (and
  // same signal: shareToken's presence IS "no session here") as the skip in
  // markdown/index.tsx.
  if (shareToken) return null;

  // Usually a cache hit; only the first `@` in a session waits for the request.
  let users = mentionIndex(space);
  if (users.length === 0) users = await ensureMentionIndex(space);
  if (context.aborted || users.length === 0) return null;

  // Match a multi-word query as a single name fragment.
  const query = found.query.toLowerCase();
  const candidates = query.includes(' ')
    ? users.filter(user => user.name.toLowerCase().includes(query))
    : users;
  const ranked = rankMentions(found.query, candidates);
  const section = t('mentionMatches', { count: ranked.length });
  const options: MentionCompletion[] = ranked.map((user) => ({
    section,
    label: user.username || user.name,
    displayLabel: user.name || mentionText(user),
    apply: mentionText(user),
    folio: { icon: 'user', description: user.username ? mentionText(user) : undefined },
  }));
  if (options.length === 0) return null;

  return {
    // Matching is ours (`filter: false`), so the range covers the `@` as well:
    // picking rewrites the whole token.
    from: line.from + found.at,
    to: context.pos,
    options,
    filter: false,
  };
}

/* ------------------------------------------------------------ extension -- */

/** Dispatched when a space's list arrives, so cached decorations rebuild once. */
export const mentionsLoadedEffect = StateEffect.define<string>();

function buildMentionDecorations(view: EditorView): DecorationSet {
  const { space, shareToken } = view.state.facet(pageContextFacet);
  if (!space || shareToken) return Decoration.none;

  const specs = computeMentionSpecs({
    doc: view.state.doc,
    tree: syntaxTree(view.state),
    ranges: view.visibleRanges,
    lookup: (handle) => mentionName(space, handle),
  });
  return Decoration.set(
    specs.map((spec) =>
      Decoration.mark({ class: 'folio-mention', attributes: { title: spec.name } }).range(
        spec.from,
        spec.to,
      ),
    ),
    true,
  );
}

/** Loads the list for whatever space the editor is showing now. */
function ensureLoaded(view: EditorView): void {
  const { space, shareToken } = view.state.facet(pageContextFacet);
  if (space && !shareToken) void ensureMentionIndex(space);
}

/**
 * Pills for known handles, in both live and source mode: the text is never
 * folded or replaced, only marked, so the markdown reads the same either way.
 */
export function mentions(): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private readonly off: () => void;

      constructor(view: EditorView) {
        ensureLoaded(view);
        this.decorations = buildMentionDecorations(view);
        this.off = onMentionsLoaded((space) => {
          if (space !== view.state.facet(pageContextFacet).space) return;
          // Outside the update cycle (a settled request), so dispatching is safe.
          view.dispatch({ effects: mentionsLoadedEffect.of(space) });
        });
      }

      update(update: ViewUpdate) {
        if (
          update.docChanged ||
          update.viewportChanged ||
          update.transactions.some(
            (tr) => tr.reconfigured || tr.effects.some((effect) => effect.is(mentionsLoadedEffect)),
          ) ||
          syntaxTree(update.state) !== syntaxTree(update.startState)
        ) {
          // The page context arrives through a reconfiguration, so the space
          // this editor shows may only become known here.
          ensureLoaded(update.view);
          this.decorations = buildMentionDecorations(update.view);
        }
      }

      destroy() {
        this.off();
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );
}
