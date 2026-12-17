/**
 * The one list of "blocks you can insert" — and, for each, the edit that
 * inserts it.
 *
 * Round 25 gave the editor a pinned toolbar with the same commands the «/»
 * menu offers. Two lists would drift apart within a round, so there is one:
 * this module owns the items and the insertion, slash-menu.ts wraps them as
 * completions (its trigger character has to be swallowed, hence the extra
 * character it reaches back for), and pin-toolbar.ts wraps them as buttons.
 *
 * Every `insert` replaces the range it is handed, so both callers describe
 * *what to replace* and nothing else: the menu passes the «/» along with the
 * query the user typed, the toolbar passes the caret (or a freshly opened
 * blank line under it).
 */
import { pickedCompletion, snippet, type Completion } from '@codemirror/autocomplete';
import { ensureSyntaxTree } from '@codemirror/language';
import { isCalloutMarkerLine, readCallout, unquoteLine } from './live-decorations';
import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import i18next from 'i18next';
import { UI_LANGUAGES } from '../i18n/languages';
import { emojiFavouritesFacet } from './emoji-complete';
import { openEmojiPicker } from './emoji-popover';
import { insertStatus } from './status-widget';
import { serializeGfmTable } from './table/model/gfm-table';
import { isTableAttrLine } from '../markdown/tableSyntax';
import { isVerbatimLine } from './visible-text';
import { tableAt } from './table/table-pointer';
import type { IconName } from './icons';
import { restyleListEdit, type ListKind } from './list-run';
import { NS, t } from './i18n';
import { requestTableFocus } from './table/cm/table-widget';
import { pickImageFiles } from './uploads';

export interface BlockItem {
  /** Translation id: `slash.<id>.name` / `.description`. */
  id: string;
  /** Extra latin words that should also match, on top of the localized names. */
  aliases: string;
  /** Markdown the entry produces — markup, not prose, so it is not translated. */
  hint: string;
  icon: IconName;
  badge?: string;
  /** Nudges an entry down the list when a near-duplicate name would outrank it. */
  demote?: number;
  /**
   * The marker this entry writes at the start of a line, for the entries that
   * are a *line style* rather than a block of their own — a heading, a list
   * item, a task. Present means `runBlockCommand` (the toolbar) converts the
   * line the caret is on instead of opening a new one below it; see the
   * comment there. The «/» menu never looks at it: it always replaces the «/»
   * and the query, which is already exactly the line the author is on.
   */
  linePrefix?: string;
  /**
   * The entry writes itself inside a callout when the caret is in one (every
   * line carrying the `> ` prefix) instead of opening after the quote.
   */
  inCallout?: true;
  /**
   * Replace `[from, to)` with what this command produces. `completion` is the
   * autocomplete entry when the «/» menu is driving, and null when a button is.
   */
  insert(view: EditorView, from: number, to: number, completion: Completion | null): void;
}

const lines = (...parts: string[]) => parts.join('\n');

/** The annotation autocomplete expects, and nothing at all for a plain click. */
const picked = (completion: Completion | null) =>
  completion ? { annotations: pickedCompletion.of(completion), userEvent: 'input.complete' } : {};

/** A static snippet, parsed once. */
function snippetInsert(template: string): BlockItem['insert'] {
  const run = snippet(template);
  return (view, from, to, completion) => run(view, completion, from, to);
}

/** A fresh 2x2 grid with empty cells, written exactly as the serializer would. */
const EMPTY_TABLE = serializeGfmTable({
  header: ['', ''],
  align: [null, null],
  rows: [
    ['', ''],
    ['', ''],
  ],
});

/** True when `pos` sits on a `>` line of a top-level callout (`> [!NOTE]`, `> [!toggle]-`). */
function calloutQuoteAt(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  if (unquoteLine(line.text).lead === '') return false;
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, line.to + 1), 100);
  if (!tree) return false;
  for (let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(line.from, 1); node; node = node.parent) {
    if (node.name === 'Blockquote') return readCallout(state.doc, node) !== null;
  }
  return false;
}

/**
 * Where a block goes inside a callout or toggle body, worked out once for every
 * block the toolbar and the «/» menu can insert.
 *
 * The block is written quoted — the `> ` prefix on every line — behind a `>`
 * separator line (a divider straight under a paragraph line would turn it into
 * a heading, a table into its header row), on a line of its own. On a blank
 * body line it takes that line's place; on a line with text it opens after the
 * end of that paragraph, never through the middle of it.
 */
interface QuotedSlot {
  /** The range the slot's lead-in replaces: the blank line, or the end of the paragraph. */
  from: number;
  to: number;
  /** `> ` (or `>` + space) — the callout's own prefix. */
  prefix: string;
  /** Everything before the slot line's content: a separator line (and the line break) when one is needed. */
  head: string;
}

function quotedSlot(view: EditorView, from: number, to: number): QuotedSlot {
  const doc = view.state.doc;
  const line = doc.lineAt(from);
  const lead = unquoteLine(line.text).lead;
  const prefix = lead.endsWith(' ') ? lead : `${lead} `;
  const rest = line.text.slice(0, from - line.from) + doc.sliceString(Math.min(to, line.to), line.to);
  if (unquoteLine(rest).text.trim() === '') {
    const separated = line.number > 1 && unquoteLine(doc.line(line.number - 1).text).text.trim() === '';
    return { from: line.from, to: line.to, prefix, head: separated ? '' : `${prefix.trimEnd()}\n` };
  }
  let last = line;
  while (last.number < doc.lines) {
    const next = doc.line(last.number + 1);
    const text = unquoteLine(next.text);
    if (text.lead === '' || text.text.trim() === '') break;
    last = next;
  }
  return { from: last.to, to: last.to, prefix, head: `\n${prefix.trimEnd()}\n` };
}

/** A multi-line block written after `prefix` on the slot line: the later lines carry it too; the last, empty one is the caret's. */
function quoteBody(text: string, prefix: string): string {
  const rows = text.split('\n');
  return rows
    .map((row, index) => (index === 0 ? row : row === '' && index < rows.length - 1 ? prefix.trimEnd() : prefix + row))
    .join('\n');
}

/** Opens the slot (separator and an empty `> ` line) and returns where the slot line's content starts. */
function openQuotedSlot(view: EditorView, from: number, to: number, completion: Completion | null): number {
  const slot = quotedSlot(view, from, to);
  const insert = slot.head + slot.prefix;
  view.dispatch({
    changes: { from: slot.from, to: slot.to, insert },
    selection: { anchor: slot.from + insert.length },
    ...picked(completion),
  });
  return slot.from + insert.length;
}

/** A snippet block (fence, diagram, divider, page tree): quoted when asked for in a callout body. */
function quotableSnippet(build: () => string): BlockItem['insert'] {
  return (view, from, to, completion) => {
    if (!calloutQuoteAt(view.state, from)) {
      snippet(build())(view, completion, from, to);
      return;
    }
    const slot = quotedSlot(view, from, to);
    const at = openQuotedSlot(view, from, to, completion);
    snippet(quoteBody(build(), slot.prefix))(view, null, at, at);
  };
}

/**
 * Writes a table (`source`, plain GFM) at `[from, to)`, parks the caret after
 * the block so the grid widget renders instead of its source, and asks the
 * widget to open `focus`. Landing the user in a working grid is the whole
 * point; leaving the caret inside the markdown would show the raw pipes instead.
 * In a callout body it is written quoted (see `QuotedSlot`).
 */
function writeTable(
  view: EditorView,
  source: string,
  focus: { row: number; col: number } | undefined,
  from: number,
  to: number,
  completion: Completion | null,
): void {
  const line = view.state.doc.lineAt(from);
  const before = view.state.sliceDoc(line.from, from);

  if (calloutQuoteAt(view.state, from)) {
    const slot = quotedSlot(view, from, to);
    const insert = slot.head + slot.prefix + quoteBody(`${source}\n`, slot.prefix);
    requestTableFocus(slot.from + slot.head.length, focus);
    view.dispatch({
      changes: { from: slot.from, to: slot.to, insert },
      selection: { anchor: slot.from + insert.length },
      scrollIntoView: true,
      ...picked(completion),
    });
    return;
  }

  // Start at the line beginning when only whitespace precedes the range, so the
  // table is never indented (an indented table stays plain source).
  const blank = before.trim() === '';
  const start = blank ? line.from : from;
  // A `[//]: # (folio-table: …)` line right under text is more of that text
  // (Reading printed it raw): it gets a blank line above it.
  const above = blank ? (line.number > 1 ? view.state.doc.line(line.number - 1).text : '') : before;
  const gap = isTableAttrLine(source.slice(0, source.indexOf('\n')).trim()) && above.trim() !== '' ? '\n' : '';
  const insert = `${blank ? '' : '\n'}${gap}${source}\n`;
  const tableFrom = (blank ? line.from : from + 1) + gap.length;

  // Before the dispatch: the widget mounts synchronously inside it and reads
  // the request while rendering.
  requestTableFocus(tableFrom, focus);
  view.dispatch({
    changes: { from: start, to, insert },
    selection: { anchor: start + insert.length },
    scrollIntoView: true,
    ...picked(completion),
  });
}

const insertTable: BlockItem['insert'] = (view, from, to, completion) =>
  writeTable(view, EMPTY_TABLE, undefined, from, to, completion);

/**
 * Confluence-style layout columns stored as a borderless, one-row GFM table.
 * The metadata is an invisible CommonMark link definition, so GitHub still
 * renders a normal table and no column content is trapped in proprietary HTML.
 */
function columnsItem(count: number): BlockItem {
  const empty = new Array<string>(count).fill('');
  const source = serializeGfmTable({
    header: [...empty],
    align: new Array(count).fill(null),
    rows: [[...empty]],
    attrs: { bg: {}, width: {}, layout: 'columns' },
  });
  const insert: BlockItem['insert'] = (view, from, to, completion) =>
    writeTable(view, source, { row: 0, col: 0 }, from, to, completion);
  return {
    id: `columns${count}`,
    aliases: `${count} columns cols layout`,
    hint: `▥ × ${count}`,
    icon: 'table',
    badge: String(count),
    inCallout: true,
    insert,
  };
}

/**
 * Opens the emoji palette at the caret. In live mode the caret may sit at the
 * edge of a widgetised block (a rendered table or diagram); the emoji then
 * lands at that block edge, which is the same place any typed character would.
 */
const insertEmoji: BlockItem['insert'] = (view, from, to, completion) => {
  view.dispatch({ changes: { from, to, insert: '' }, ...picked(completion) });
  const at = view.state.selection.main.head;
  const coords = view.coordsAtPos(at);
  openEmojiPicker({
    x: coords?.left ?? 0,
    y: coords?.bottom ?? 0,
    favourites: view.state.facet(emojiFavouritesFacet),
    onPick: (emoji) => {
      const head = view.state.selection.main.head;
      view.dispatch({ changes: { from: head, insert: emoji }, selection: { anchor: head + emoji.length } });
    },
    onClose: () => view.focus(),
  });
};

/**
 * A status badge at the caret, with its popover open. The trigger text (the «/»
 * and whatever was typed after it) is removed first, so the tag never takes it
 * for a label — `insertStatus` wraps a selection, and there is none here.
 */
const insertStatusTag: BlockItem['insert'] = (view, from, to, completion) => {
  view.dispatch({ changes: { from, to, insert: '' }, ...picked(completion) });
  insertStatus(view);
};

/** Opens the OS file picker and hands the result to the upload pipeline. */
const insertImage: BlockItem['insert'] = (view, from, to, completion) => {
  if (calloutQuoteAt(view.state, from)) {
    // The file lands at the caret: park it on a quoted line of its own.
    openQuotedSlot(view, from, to, completion);
  } else {
    view.dispatch({ changes: { from, to, insert: '' }, ...picked(completion) });
  }
  pickImageFiles(view);
};

/**
 * A callout or toggle asked for inside a callout body. A quote nested in the
 * quote (`> > [!NOTE]`) is not drawn as a frame in live mode, so the new block
 * opens as a sibling after the whole callout instead — the same place the
 * toolbar has always put it.
 */
function siblingCallout(build: () => string): BlockItem['insert'] {
  return (view, from, to, completion) => {
    if (!calloutQuoteAt(view.state, from)) {
      snippet(build())(view, completion, from, to);
      return;
    }
    const line = view.state.doc.lineAt(from);
    // Drop the trigger (and the now empty body line it stood on), then open below the callout.
    const blank = unquoteLine(line.text.slice(0, from - line.from) + view.state.sliceDoc(Math.min(to, line.to), line.to)).text.trim() === '';
    const pos = blank ? Math.max(line.from - 1, 0) : from;
    view.dispatch({ changes: { from: pos, to: blank ? line.to : to, insert: '' } });
    const end = quoteEndAround(view.state, Math.min(pos, view.state.doc.length));
    const at = openBlockLineAt(view, end ?? view.state.doc.length);
    snippet(build())(view, completion, at, at);
  };
}

/**
 * A collapsible block: an Obsidian foldable callout of its own `toggle` type
 * (live mode draws it as a neutral toggle, reading mode as <details>). `+` so
 * it starts open and the body can be typed on the next line.
 */
const insertToggle = siblingCallout(() => lines(`> [!toggle]- \${${t('slash.expand.summary')}}`, ''));

const insertMermaid = quotableSnippet(() => lines('```mermaid', t('slash.mermaid.code'), '```', ''));

export const BLOCK_ITEMS: readonly BlockItem[] = [
  { id: 'heading1', aliases: 'heading h1', hint: '# …', icon: 'heading', badge: '1', linePrefix: '# ', insert: snippetInsert('# ${}') },
  { id: 'heading2', aliases: 'heading h2', hint: '## …', icon: 'heading', badge: '2', linePrefix: '## ', insert: snippetInsert('## ${}') },
  { id: 'heading3', aliases: 'heading h3', hint: '### …', icon: 'heading', badge: '3', linePrefix: '### ', insert: snippetInsert('### ${}') },
  { id: 'text', aliases: 'text paragraph', hint: '', icon: 'text', linePrefix: '', insert: snippetInsert('${}') },
  { id: 'list', aliases: 'list bullet ul', hint: '- …', icon: 'list', linePrefix: '- ', insert: snippetInsert('- ${}') },
  { id: 'ordered', aliases: 'ordered list ol numbered', hint: '1. …', icon: 'listOrdered', linePrefix: '1. ', insert: snippetInsert('1. ${}') },
  { id: 'task', aliases: 'task todo checklist check', hint: '- [ ] …', icon: 'checklist', linePrefix: '- [ ] ', insert: snippetInsert('- [ ] ${}') },
  { id: 'table', aliases: 'table grid', hint: '| … | … |', icon: 'table', inCallout: true, insert: insertTable },
  columnsItem(2),
  columnsItem(3),
  columnsItem(4),
  columnsItem(5),
  { id: 'code', aliases: 'code fence', hint: '``` …', icon: 'code', inCallout: true, insert: quotableSnippet(() => lines('```${}', '', '```', '')) },
  { id: 'mermaid', aliases: 'mermaid diagram flowchart', hint: '```mermaid', icon: 'diagram', inCallout: true, insert: insertMermaid },
  { id: 'image', aliases: 'image picture img upload', hint: '', icon: 'image', inCallout: true, insert: insertImage },
  // Tab walks the two stops: the label first, then the target. The floating
  // and pinned toolbars offer the same thing over a selection — see
  // format.ts's `linkEdit`, which is what those hosts run.
  { id: 'link', aliases: 'link url href anchor', hint: '[…](…)', icon: 'link', insert: snippetInsert('[${text}](${url})') },
  { id: 'imageLink', aliases: 'image link url', hint: '![…](…)', icon: 'image', insert: snippetInsert('![${alt}](${path.png})'), demote: 30 },
  { id: 'quote', aliases: 'quote blockquote', hint: '> …', icon: 'quote', insert: snippetInsert('> ${}') },
  { id: 'note', aliases: 'note callout info', hint: '> [!NOTE]', icon: 'info', insert: siblingCallout(() => lines('> [!NOTE]', '> ${}')) },
  { id: 'tip', aliases: 'tip callout', hint: '> [!TIP]', icon: 'bulb', insert: siblingCallout(() => lines('> [!TIP]', '> ${}')) },
  { id: 'important', aliases: 'important callout', hint: '> [!IMPORTANT]', icon: 'important', insert: siblingCallout(() => lines('> [!IMPORTANT]', '> ${}')) },
  { id: 'warning', aliases: 'warning callout', hint: '> [!WARNING]', icon: 'alert', insert: siblingCallout(() => lines('> [!WARNING]', '> ${}')) },
  { id: 'expand', aliases: 'expand details collapse toggle spoiler', hint: '> [!toggle]', icon: 'expand', insert: insertToggle },
  { id: 'emoji', aliases: 'emoji smile icon', hint: '(( / :name', icon: 'bulb', insert: insertEmoji },
  { id: 'status', aliases: 'status badge lozenge tag label', hint: ':status[…]', icon: 'tag', insert: insertStatusTag },
  { id: 'pagetree', aliases: 'pagetree tree children subpages', hint: '::pagetree', icon: 'sitemap', inCallout: true, insert: quotableSnippet(() => lines('::pagetree{depth=2}', '${}')) },
  { id: 'divider', aliases: 'divider hr line', hint: '---', icon: 'divider', inCallout: true, insert: quotableSnippet(() => lines('---', '${}')) },
];

export const blockItemById = (id: string): BlockItem | undefined => BLOCK_ITEMS.find((item) => item.id === id);

/**
 * Every language's name joins the match string, so a query typed in any of the
 * interface languages finds the entry regardless of which one is active.
 */
export function matchText(item: BlockItem): string {
  const names = UI_LANGUAGES.map((lng) => i18next.t(`${NS}:slash.${item.id}.name`, { lng }));
  return [...new Set(names), item.aliases].join(' ');
}

/**
 * Ids that earn their own button on the pinned toolbar, in order — the ones
 * the owner named for round 25: headings, lists, the check-list, the table,
 * code, mermaid, an image, the callouts, the divider and the page tree.
 * Everything else lands in the toolbar's overflow menu, derived below rather
 * than written out a second time.
 */
export const TOOLBAR_PRIMARY: readonly string[] = [
  'heading1',
  'heading2',
  'heading3',
  'list',
  'ordered',
  'task',
  'table',
  'code',
  'mermaid',
  'image',
  'note',
  'tip',
  'important',
  'warning',
  'divider',
  'pagetree',
];

/**
 * Already buttons of their own in the formatting group (the status tag too) —
 * and all of them act on the selection, which `runBlockCommand` (the overflow menu's caller) would have
 * thrown away by opening a fresh line first.
 */
const TOOLBAR_SKIP: readonly string[] = ['quote', 'link', 'status'];

/** The four callout kinds: one «Callout» dropdown on the pinned toolbar instead of four buttons. */
export const CALLOUT_IDS: readonly string[] = ['note', 'tip', 'important', 'warning'];

export const toolbarPrimaryItems = (): BlockItem[] =>
  TOOLBAR_PRIMARY.map(blockItemById).filter((item): item is BlockItem => item != null);

export const toolbarOverflowItems = (): BlockItem[] =>
  BLOCK_ITEMS.filter((item) => !TOOLBAR_PRIMARY.includes(item.id) && !TOOLBAR_SKIP.includes(item.id));

/* ------------------------------------------------------- caret placement -- */

/**
 * The container a line already sits in — its indent and any blockquote
 * markers. A new line marker goes INSIDE it: `> text` asked to be a heading
 * becomes `> ## text`, a heading in a quote, not an unquoted one.
 */
const LINE_CARRY = /^[ \t]*(?:>[ \t]?)*/;

/**
 * The line marker a line-style command replaces. Task before bullet, because
 * `- [ ] x` starts with a bullet too.
 */
const LINE_MARKER = /^(?:#{1,6}[ \t]+|[-*+][ \t]+\[[ xX]\][ \t]+|[-*+][ \t]+|\d+[.)][ \t]+)/;

/**
 * Splits what a line opens with into its container (`carry` — indent and any
 * blockquote markers) and its line marker (`marker` — heading hashes, bullet,
 * task box, ordered number). Exported for slash-menu.ts: the «/» trigger has
 * to know whether everything before the slash is just this lead, so that «/»
 * typed inside a list item still opens the menu (owner, 11.09: "it does not
 * work if I am already in a list"), and the entry that is picked then replaces the marker
 * instead of writing a second one after it.
 */
export function lineLead(text: string): { carry: string; marker: string } {
  const carry = LINE_CARRY.exec(text)?.[0] ?? '';
  const marker = LINE_MARKER.exec(text.slice(carry.length))?.[0] ?? '';
  return { carry, marker };
}

const LIST_PREFIX_KIND: Record<string, ListKind | undefined> = { '- ': 'bullet', '1. ': 'ordered', '- [ ] ': 'task' };

/**
 * Restyle every line the selection touches as `prefix`.
 *
 * The old marker goes and the text stays, so this is a conversion, not an
 * insertion: `Heading 2` on a paragraph makes that paragraph a heading, and
 * `Text` on a heading makes it a paragraph again. The selection is mapped
 * with `assoc: 1` so a caret sitting on a blank line ends up AFTER the marker
 * that was just written there, ready to type — the same place the old
 * insert-a-fresh-block path used to leave it.
 */
function restyleLines(view: EditorView, prefix: string): void {
  const state = view.state;
  const range = state.selection.main;
  const listKind = LIST_PREFIX_KIND[prefix];
  if (listKind) {
    // List types act on a whole run and number consecutively; see list-run.ts.
    const edits = restyleListEdit(state.doc, range.from, range.to, listKind).filter(
      (edit) => !isCalloutMarkerLine(state.doc.lineAt(edit.from).text) && !isVerbatimLine(state, state.doc.lineAt(edit.from).number),
    );
    if (edits.length === 0) return;
    const set = state.changes(edits);
    view.dispatch({
      changes: set,
      selection: { anchor: set.mapPos(range.anchor, 1), head: set.mapPos(range.head, 1) },
      scrollIntoView: true,
    });
    return;
  }
  const first = state.doc.lineAt(range.from).number;
  const last = state.doc.lineAt(range.to).number;

  const changes: { from: number; to: number; insert: string }[] = [];
  for (let number = first; number <= last; number++) {
    const line = state.doc.line(number);
    // A callout's marker line keeps its shape: `> # [!NOTE]` is no callout;
    // a table row, a fence or a folio-table line is no line to style either.
    if (isCalloutMarkerLine(line.text) || isVerbatimLine(state, number)) continue;
    const carry = LINE_CARRY.exec(line.text)?.[0] ?? '';
    const marker = LINE_MARKER.exec(line.text.slice(carry.length))?.[0] ?? '';
    if (marker === prefix) continue;
    changes.push({ from: line.from + carry.length, to: line.from + carry.length + marker.length, insert: prefix });
  }
  if (changes.length === 0) return;

  const set = state.changes(changes);
  view.dispatch({
    changes: set,
    selection: { anchor: set.mapPos(range.anchor, 1), head: set.mapPos(range.head, 1) },
    scrollIntoView: true,
  });
}

/* ------------------------------------------------- blocks and containers -- */

/** Entries that are inline or line-level, never a top-level block of their own. */
const NOT_A_BLOCK = new Set(['status', 'emoji', 'link', 'imageLink']);

/** A block item: anything that must sit at column 0, outside any list item. */
export const isBlockItem = (item: BlockItem): boolean => item.linePrefix === undefined && !NOT_A_BLOCK.has(item.id);

/** A list line with nothing after its marker (`- `, `1. `, `- [ ] `). */
const EMPTY_ITEM = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]*(?:\[[ xX]\][ \t]*)?$/;
const QUOTE_LINE = /^[ \t]*>/;

/** The end (line end) of the outermost list the line belongs to, or null. */
export function listEndAround(state: EditorState, pos: number): number | null {
  const tree = ensureSyntaxTree(state, state.doc.length, 100);
  if (!tree) return null;
  const line = state.doc.lineAt(pos);
  let node = tree.resolveInner(Math.max(line.from, line.to), -1);
  let outer: { from: number; to: number } | null = null;
  for (let cur: typeof node | null = node; cur; cur = cur.parent) {
    if (cur.name === 'Blockquote') return null; // a list inside a quote is the quote's business
    if (cur.name === 'BulletList' || cur.name === 'OrderedList') outer = { from: cur.from, to: cur.to };
  }
  if (!outer) return null;
  let end = state.doc.lineAt(Math.min(outer.to, state.doc.length));
  if (end.from === outer.to && end.number > 1 && outer.to > outer.from) end = state.doc.line(end.number - 1);
  return Math.max(end.to, line.to);
}

/** The end of the contiguous `>` lines the line belongs to, or null when it is not quoted. */
function quoteEndAround(state: EditorState, pos: number): number | null {
  const doc = state.doc;
  let line = doc.lineAt(pos);
  if (!QUOTE_LINE.test(line.text)) return null;
  while (line.number < doc.lines && QUOTE_LINE.test(doc.line(line.number + 1).text)) line = doc.line(line.number + 1);
  return line.to;
}

/**
 * Open a fresh line for a block after position `end` (a line end): a blank
 * line before it, so the block cannot read as a continuation of the item, and
 * one after it when text follows. Returns the fresh line's start.
 */
function openBlockLineAt(view: EditorView, end: number): number {
  const doc = view.state.doc;
  const next = doc.lineAt(end).number < doc.lines ? doc.line(doc.lineAt(end).number + 1) : null;
  const gap = next && next.text.trim() !== '' ? '\n\n\n' : '\n\n';
  view.dispatch({ changes: { from: end, insert: gap }, selection: { anchor: end + 2 } });
  return end + 2;
}

/**
 * Where a block goes when the caret is inside a list item or a quote: after
 * the whole container, never inside it. Null when the line is neither.
 */
function containerEnd(state: EditorState, pos: number): number | null {
  return quoteEndAround(state, pos) ?? listEndAround(state, pos);
}

/** Blocks whose lines are literal text: a block command run in one must not write into it. */
const LITERAL_BLOCKS = new Set(['FencedCode', 'HTMLBlock', 'CommentBlock']);

/** The end (line end) of the fenced / HTML / comment block that contains `pos`, or null. */
export function literalBlockEnd(state: EditorState, pos: number): number | null {
  const tree = ensureSyntaxTree(state, state.doc.length, 100);
  if (!tree) return null;
  const at = Math.min(pos, state.doc.length);
  for (const side of [-1, 1] as const) {
    for (let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(at, side); node; node = node.parent) {
      if (LITERAL_BLOCKS.has(node.name)) return state.doc.lineAt(Math.max(node.from, node.to - 1)).to;
    }
  }
  return null;
}

/**
 * Replace an empty list item (the dangling `- `) with the block, at column 0
 * and after a blank line. `to` extends the range past the line when the «/»
 * query sits on it.
 */
export function replaceEmptyItem(view: EditorView, item: BlockItem, lineFrom: number, to: number, completion: Completion | null): void {
  const doc = view.state.doc;
  const line = doc.lineAt(lineFrom);
  // Empty the line first: a snippet copies the indent of the line it lands on,
  // and an indented nested marker would drag the block back under the list.
  const blankBefore = line.number === 1 || doc.line(line.number - 1).text.trim() === '';
  view.dispatch({ changes: { from: line.from, to: Math.max(to, line.to), insert: blankBefore ? '' : '\n' } });
  const at = line.from + (blankBefore ? 0 : 1);
  item.insert(view, at, at, completion);
}

/** The line's text carries nothing but a list marker (and maybe the «/» query). */
export function isEmptyListItem(text: string): boolean {
  return EMPTY_ITEM.test(text);
}

/**
 * Insert a block that was asked for from inside a list item or a quote.
 * Returns false when the caret is in neither, leaving the caller's own path.
 * An empty item is replaced; anything else gets the block after the container.
 */
export function insertBlockOutsideContainer(
  view: EditorView,
  item: BlockItem,
  pos: number,
  completion: Completion | null,
): boolean {
  if (!isBlockItem(item)) return false;
  // A table asked for from a callout body is written into the callout.
  if (item.inCallout && calloutQuoteAt(view.state, pos)) {
    item.insert(view, pos, pos, completion);
    return true;
  }
  const line = view.state.doc.lineAt(pos);
  if (isEmptyListItem(line.text)) {
    replaceEmptyItem(view, item, line.from, line.to, completion);
    return true;
  }
  const end = containerEnd(view.state, pos);
  if (end === null) return false;
  const at = openBlockLineAt(view, end);
  item.insert(view, at, at, completion);
  return true;
}

/**
 * What a toolbar button does — which is not always what the «/» menu entry
 * behind it does.
 *
 * Two contracts live in this one strip, and round 28 (QA-3) is where they were
 * told apart:
 *
 *  - **Line styles** (headings, the lists, the task) are a property of the
 *    line the caret is on, exactly like B/I/U are a property of the selection.
 *    A toolbar that answers "Heading 2" with a *new, empty* `## ` below the
 *    paragraph you meant to promote is answering a question nobody asked, and
 *    it leaves an empty heading behind when the author gives up on it. These
 *    convert in place; nothing is destroyed, the text keeps its text.
 *  - **Blocks** (a table, a fence, a diagram, a callout, an image, a divider)
 *    are new content. Those still land on a line of their own, because there
 *    is no way to turn a paragraph into a table without eating it: a blank
 *    line is used as-is, and a line with text on it keeps its text while the
 *    block opens below.
 *
 * The «/» menu goes through `item.insert` directly and is unaffected — there
 * the range being replaced IS the line the author is typing on.
 */
export function runBlockCommand(view: EditorView, item: BlockItem): void {
  if (item.linePrefix !== undefined) {
    restyleLines(view, item.linePrefix);
    view.focus();
    return;
  }

  const state = view.state;
  const range = state.selection.main;
  // With the caret or a selection end inside a fenced code block (or an HTML block) the block goes after it:
  // written into the fence, the new block's own ``` closes the fence early and turns the rest of the page into
  // code (fuzz seed 1 episode 29). A fence in a quote or list item goes after that container, as any block does.
  if (isBlockItem(item)) {
    const inFence = [range.from, range.to].map((pos) => literalBlockEnd(state, pos)).filter((end): end is number => end !== null);
    if (inFence.length) {
      const fenceEnd = Math.max(...inFence, state.doc.lineAt(range.to).to);
      const end = containerEnd(state, fenceEnd) ?? fenceEnd;
      const at = openBlockLineAt(view, end);
      item.insert(view, at, at, null);
      view.focus();
      return;
    }
  }
  // From a table's markdown (its source open, or a selection ending in it) the
  // block goes after the whole table: opened after one of its rows, it cut the
  // grid in two and left the rest as loose `| … |` lines.
  const endTable = tableAt(state, range.to);
  const startTable = tableAt(state, range.from);
  const from = startTable ? startTable.to : range.from;
  const line = state.doc.lineAt(from);
  const lineEnd = Math.max(endTable ? endTable.to : state.doc.lineAt(range.to).to, line.to);

  // From inside a list item or a quote a block goes after the whole container:
  // opened right below the line it would be read as the item's continuation.
  if (insertBlockOutsideContainer(view, item, startTable || endTable ? lineEnd : range.from, null)) {
    view.focus();
    return;
  }

  if (line.text.trim() === '') {
    // The blank line right under a table or text is its separator: a block
    // written onto it was glued to them (a new table merged into the one above).
    const above = line.number > 1 ? view.state.doc.line(line.number - 1).text : '';
    if (above.trim() !== '' && !QUOTE_LINE.test(line.text)) {
      view.dispatch({ changes: { from: line.from, insert: '\n' }, selection: { anchor: line.from + 1 } });
      const fresh = view.state.doc.lineAt(line.from + 1);
      item.insert(view, fresh.from, Math.max(fresh.to, lineEnd + 1), null);
    } else item.insert(view, line.from, Math.max(line.to, lineEnd), null);
  } else {
    // A blank line between: right under text, `---` made that text a heading
    // (setext) in Reading, `::pagetree` and a pipe row were more of the
    // paragraph or the table above, and a second table merged into the first.
    view.dispatch({ changes: { from: lineEnd, insert: '\n\n' }, selection: { anchor: lineEnd + 2 } });
    const fresh = view.state.doc.lineAt(view.state.selection.main.head);
    item.insert(view, fresh.from, fresh.to, null);
  }
  view.focus();
}
