/**
 * The floating formatting toolbar (round 21) and the hotkeys behind it.
 *
 * One bar, two hosts: over a selection in the CodeMirror document it rides a
 * CodeMirror tooltip (positioned by CodeMirror, rendered into `<body>` like
 * every other popup here so the editor's scroll container cannot clip it), and
 * over a selection inside a table cell's `<textarea>` it is the same DOM,
 * mounted next to the field by hand. The edits themselves are pure — see
 * format.ts, which also explains why underline is `++text++` (it used to be an
 * `<ins>` tag pair that could cross a `**` pair) and highlight is `==text==`.
 */
import { looksLikeAddress, openFieldLinkPopover, openLinkPopover } from './link-popover';
import { linkAround } from './link-span';
import { isCalloutMarkerLine } from './live-decorations';
import { isVerbatimLine, visiblePieces } from './visible-text';
import { pageContextFacet } from './live-preview';
import { EditorSelection, Prec, StateField, type EditorState, type Extension } from '@codemirror/state';
import { EditorView, keymap, showTooltip, type Command, type KeyBinding, type Tooltip } from '@codemirror/view';
import { BG_TOKENS } from '../markdown/tableSyntax';
import { resolvePaletteToken, type PaletteSpelling, type PaletteToken } from '@shared/palette';
import { buildPaletteSwatches } from './palette-swatches';
import {
  HIGHLIGHT_COLORS,
  INLINE_MARKS,
  applyFormatEdit,
  formatActiveIn,
  highlightColorAt,
  highlightColorEdit,
  clearFormatEdit,
  inlineFormatEdit,
  linkEdit,
  quoteEdit,
  statusTarget,
  type FormatEdit,
  type InlineFormat,
} from './format';
import { commentOnSelection, commentsBridge, isCommentShortcut } from './comment-highlights';
import { createIcon, type IconName } from './icons';
import { t } from './i18n';
import { languageChangedEffect } from './i18n-reload';
import { openMenu, type MenuEntry } from './popup-menu';
import { insertStatus } from './status-widget';
import { STATUS_COLORS, cleanStatusLabel, parseStatusAt, serializeStatus, unescapeStatusLabel, type StatusColor } from '@shared/status';

/** Everything the bar can offer: the toggles, plus the two block-ish commands. */
type BarCommand = InlineFormat | 'quote' | 'link' | 'status' | 'comment' | 'clear';

const ICONS: Record<BarCommand, IconName> = {
  bold: 'bold',
  italic: 'italic',
  underline: 'underline',
  strike: 'strike',
  code: 'code',
  highlight: 'highlight',
  quote: 'quote',
  link: 'link',
  status: 'tag',
  comment: 'comment',
  clear: 'clearFormat',
};

const HOTKEYS: Record<BarCommand, string> = {
  bold: 'B',
  italic: 'I',
  underline: 'U',
  strike: '⇧X',
  code: 'E',
  highlight: '',
  quote: '',
  // NOT ⌘K: that one opens the quick switcher app-wide. See LINK_KEY below.
  link: '⇧K',
  status: '',
  // Mod-Alt-m, spelled out in title(): modLabel() + a key cannot say it.
  comment: '',
  // Mod-\, the Google Docs spelling.
  clear: '\\',
};

function modLabel(): string {
  if (typeof navigator === 'undefined') return 'Ctrl+';
  const platform = navigator.platform || navigator.userAgent || '';
  return /Mac|iP(hone|ad|od)/.test(platform) ? '⌘' : 'Ctrl+';
}

function title(kind: BarCommand): string {
  const label = t(`format.${kind}`);
  if (kind === 'comment') return `${label} (${modLabel() === '⌘' ? '⌘⌥M' : 'Ctrl+Alt+M'})`;
  const key = HOTKEYS[kind];
  return key ? `${label} (${modLabel()}${key})` : label;
}

/* ------------------------------------------------------------- shared bar -- */

/** What the highlight colour menu can pick: a palette token, or `none` to take the highlight off. */
export type HighlightPick = PaletteToken | 'none';

export interface FormatBarOptions {
  /** Block quote is a block construct — offered outside table cells only. */
  quote: boolean;
  /** Whether a format currently wraps the selection, for the pressed state. */
  isActive(kind: InlineFormat): boolean;
  onFormat(kind: InlineFormat): void;
  /** Strip every inline format from the selection (links, tags and mentions stay). */
  onClear?(): void;
  onQuote?(): void;
  /** Round 28: wrap the selection in a markdown link. Both hosts get it. */
  onLink?(): void;
  /**
   * Wrap the selection in a status tag (or insert one). The CodeMirror hosts
   * insert a grey tag and open the editing popover; a table cell (which renders
   * tags too) opens a colour menu and writes the picked tag.
   */
  onStatus?(): void;
  /** Start an inline comment on the selection (comment-highlights.ts); CodeMirror hosts and table cells, and only where the user may comment. */
  onComment?(): void;
  /**
   * The colour chevron beside the highlight button (the owner, 24.09.2026:
   * "give highlight a choice of color"). `highlightColor` answers which swatch
   * is current: a token, `null` for the default yellow, `undefined` when the
   * selection is not highlighted.
   */
  onHighlightColor?(pick: HighlightPick): void;
  highlightColor?(): PaletteSpelling | null | undefined;
}

/** The swatch row the chevron opens — the shared palette (palette-swatches.ts) plus «none». */
function highlightSwatches(current: PaletteSpelling | null | undefined, pick: (choice: HighlightPick) => void): MenuEntry {
  const resolved = current === undefined ? 'none' : (resolvePaletteToken(current) ?? 'yellow');
  return {
    kind: 'custom',
    render(host, api) {
      host.className = 'folio-swatch-row';
      const caption = document.createElement('span');
      caption.className = 'folio-tablemenu__caption';
      caption.textContent = t('format.highlightColor');
      host.append(
        caption,
        buildPaletteSwatches({
          use: 'highlight',
          label: t('format.highlightColor'),
          extra: { kind: 'none', label: t('format.highlightNone'), position: 'end' },
          current: resolved,
          register: api.register,
          onPick: (choice) => pick(choice),
        }).el,
      );
    },
  };
}

export function buildFormatBar({
  quote,
  isActive,
  onFormat,
  onClear,
  onQuote,
  onLink,
  onStatus,
  onComment,
  onHighlightColor,
  highlightColor,
}: FormatBarOptions): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'cm-folio-format';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', t('format.aria'));

  const add = (kind: BarCommand, run: () => void, active: boolean) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cm-folio-format__btn';
    button.dataset.format = kind;
    button.title = title(kind);
    button.setAttribute('aria-label', t(`format.${kind}`));
    button.setAttribute('aria-pressed', String(active));
    button.appendChild(createIcon(ICONS[kind]));
    // Keeps the selection (and the editor's focus) exactly where it is: a
    // toolbar that clears what you selected is a toolbar that cannot work.
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      run();
    });
    bar.appendChild(button);
  };

  for (const kind of ['bold', 'italic', 'underline', 'strike', 'code', 'highlight'] as const) {
    add(kind, () => onFormat(kind), isActive(kind));
  }
  if (onHighlightColor) {
    const chevron = document.createElement('button');
    chevron.type = 'button';
    chevron.className = 'cm-folio-format__btn cm-folio-format__btn--color';
    chevron.title = t('format.highlightColor');
    chevron.setAttribute('aria-label', t('format.highlightColor'));
    chevron.setAttribute('aria-haspopup', 'menu');
    chevron.appendChild(createIcon('chevronDown'));
    chevron.addEventListener('mousedown', (event) => event.preventDefault());
    chevron.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const rect = chevron.getBoundingClientRect();
      // No focus for the menu: taking it would blur a table cell's field and
      // commit the cell out from under the palette (see popup-menu.ts).
      openMenu({
        x: rect.left,
        y: rect.bottom + 4,
        ariaLabel: t('format.highlightColor'),
        takeFocus: false,
        items: [highlightSwatches(highlightColor?.(), onHighlightColor)],
      });
    });
    bar.appendChild(chevron);
  }
  if (onClear) add('clear', onClear, false);
  // Separated from the toggles above: these two write a construct rather than
  // switching one on and off, and the divider is what says so.
  if (onLink || onStatus || onComment || (quote && onQuote)) {
    const sep = document.createElement('span');
    sep.className = 'cm-folio-format__sep';
    bar.appendChild(sep);
  }
  if (onLink) add('link', onLink, false);
  if (onStatus) add('status', onStatus, false);
  if (quote && onQuote) add('quote', onQuote, false);
  if (onComment) add('comment', onComment, false);
  return bar;
}

/* ------------------------------------------------- CodeMirror integration -- */

/**
 * The lines the selection touches, plus the offset they start at. Whole lines
 * rather than a few characters of padding: format.ts finds the RUN the
 * selection sits in (`runsOf`), and a run's opening marker can be a whole
 * sentence away. Inline runs never cross a line, so this is still O(line).
 */
function sliceAround(state: EditorState, from: number, to: number) {
  const start = state.doc.lineAt(from).from;
  const end = state.doc.lineAt(to).to;
  return { start, text: state.doc.sliceString(start, end) };
}

function dispatchEdit(view: EditorView, offset: number, edit: FormatEdit): boolean {
  if (edit.changes.length === 0) {
    // A caret stepping out of a run is a selection move and nothing else.
    const main = view.state.selection.main;
    if (edit.selection.from + offset === main.from && edit.selection.to + offset === main.to) return false;
    view.dispatch({ selection: EditorSelection.single(edit.selection.from + offset, edit.selection.to + offset) });
    view.focus();
    return true;
  }
  view.dispatch({
    changes: edit.changes.map((change) => ({
      from: change.from + offset,
      to: change.to + offset,
      insert: change.insert,
    })),
    selection: EditorSelection.single(edit.selection.from + offset, edit.selection.to + offset),
    scrollIntoView: true,
    userEvent: 'input.format',
  });
  view.focus();
  return true;
}

/** Run a per-line format edit over every visible piece of the selection, as one change. */
function formatPieces(
  view: EditorView,
  edit: (text: string, from: number, to: number) => FormatEdit,
  active: (text: string, from: number, to: number) => boolean,
): boolean | null {
  const range = view.state.selection.main;
  if (range.empty) return null;
  const pieces = visiblePieces(view.state, range.from, range.to);
  if (pieces.length === 0) return true; // nothing visible to format: the key is ours, nothing happens
  if (pieces.length === 1 && pieces[0].from === range.from && pieces[0].to === range.to) return null;
  const sliced = pieces.map((piece) => {
    const line = view.state.doc.lineAt(piece.from);
    return { ...piece, start: line.from, text: line.text };
  });
  // All on already: take it off everywhere. Otherwise add it where it is missing.
  const allOn = sliced.every((p) => active(p.text, p.from - p.start, p.to - p.start));
  const changes: { from: number; to: number; insert: string }[] = [];
  for (const p of sliced) {
    if (!allOn && active(p.text, p.from - p.start, p.to - p.start)) continue;
    for (const c of edit(p.text, p.from - p.start, p.to - p.start).changes) changes.push({ from: c.from + p.start, to: c.to + p.start, insert: c.insert });
  }
  if (changes.length === 0) return true;
  const set = view.state.changes(changes);
  view.dispatch({
    changes: set,
    selection: EditorSelection.single(set.mapPos(pieces[0].from, 1), set.mapPos(pieces[pieces.length - 1].to, -1)),
    scrollIntoView: true,
    userEvent: 'input.format',
  });
  view.focus();
  return true;
}

/**
 * Inline code over text that carries other marks: inside backticks every
 * `**`, `==` and `:status[…]` is literal, and Reading printed them as such. The
 * marks come off first (clear-format), then the backticks go on.
 */
const STATUS_TAG = /:status\[((?:\\.|[^\]\\\n])*)\](?:\{[^}\n]*\})?/g;

function codeEdit(text: string, from: number, to: number): FormatEdit {
  if (from === to || formatActiveIn(text, from, to, 'code')) return inlineFormatEdit(text, from, to, 'code');
  const cleared = clearFormatEdit(text, from, to);
  let mid = applyFormatEdit(text, cleared);
  let { from: a, to: b } = cleared.changes.length ? cleared.selection : { from, to };
  // A status badge gives its label: `:status[Done]` is no badge between backticks.
  const plain = mid.slice(a, b).replace(STATUS_TAG, (_whole, label: string) => unescapeStatusLabel(label));
  mid = mid.slice(0, a) + plain + mid.slice(b);
  b = a + plain.length;
  if (mid === text) return inlineFormatEdit(text, from, to, 'code');
  const wrap = inlineFormatEdit(mid, a, b, 'code');
  return { changes: [{ from: 0, to: text.length, insert: applyFormatEdit(mid, wrap) }], selection: wrap.selection };
}

export function formatCommand(kind: InlineFormat): Command {
  const edit = (text: string, from: number, to: number) => (kind === 'code' ? codeEdit(text, from, to) : inlineFormatEdit(text, from, to, kind));
  return (view) => {
    const pieced = formatPieces(view, edit, (text, from, to) => formatActiveIn(text, from, to, kind));
    if (pieced !== null) return pieced;
    const range = view.state.selection.main;
    const { start, text } = sliceAround(view.state, range.from, range.to);
    return dispatchEdit(view, start, edit(text, range.from - start, range.to - start));
  };
}

/** Remove every inline format from the selection, or from the word at the caret. */
export const clearFormatCommand: Command = (view) => {
  if (view.state.readOnly) return false;
  // Over several blocks: each line's visible text on its own, a table's or a fence's markdown left alone.
  const pieced = formatPieces(view, (text, from, to) => clearFormatEdit(text, from, to), () => true);
  if (pieced !== null) return pieced;
  const range = view.state.selection.main;
  const { start, text } = sliceAround(view.state, range.from, range.to);
  const edit = clearFormatEdit(text, range.from - start, range.to - start);
  if (edit.changes.length === 0) return true; // the key is ours either way: never fall through to a browser default
  return dispatchEdit(view, start, edit);
};

/** The old behaviour, kept for the cases the popover cannot serve (a selection over several lines). */
function placeholderLink(view: EditorView): boolean {
  const range = view.state.selection.main;
  const { start, text } = sliceAround(view.state, range.from, range.to);
  return dispatchEdit(view, start, linkEdit(text, range.from - start, range.to - start));
}

/**
 * "Make this a link": opens the link popover at the selection (link-popover.ts)
 * — an address or a page to pick — and writes `[selection](target)` only when
 * one is chosen. Esc leaves the document exactly as it was. A selection over
 * several lines cannot be one link and keeps the placeholder behaviour.
 */
export const linkCommand: Command = (view) => {
  if (view.state.readOnly) return false;
  // A whole line (a triple click) holds its hidden `## ` / `- ` / `> [!NOTE] `:
  // the link goes on the visible text, `[## Heading](url)` is no heading.
  const picked = view.state.selection.main;
  const doc0 = view.state.doc;
  if (!picked.empty) {
    const pieces = visiblePieces(view.state, picked.from, picked.to);
    if (pieces.length === 0) return true;
    // Lines that are blocks of their own (heading, items, a callout's title and
    // body) cannot share one link: it goes on the first.
    const own = pieces.length > 1 && pieces.some((p) => doc0.lineAt(p.from).from !== p.from);
    const target = own ? pieces[0] : { from: pieces[0].from, to: pieces[pieces.length - 1].to };
    if (target.from !== picked.from || target.to !== picked.to) {
      view.dispatch({ selection: EditorSelection.single(target.from, target.to) });
    }
  }
  const range = view.state.selection.main;
  const doc = view.state.doc;
  if (range.to > doc.lineAt(range.from).to) return placeholderLink(view);

  // Over (or inside) an existing link the popover retargets that link; across
  // the edge of one, any new link would nest or break, so nothing happens.
  const line = doc.lineAt(range.from);
  const lineFrom = line.from;
  const around = linkAround(line.text, range.from - lineFrom, range.to - lineFrom);
  if (around?.kind === 'partial') return false;
  const existing = around?.kind === 'inside' ? around.span : null;

  const raw = doc.sliceString(range.from, range.to);
  if (!existing && range.from !== range.to && !/\S/.test(raw)) return placeholderLink(view);
  const lead = range.empty ? 0 : /^\s*/.exec(raw)![0].length;
  const trail = range.empty ? 0 : /\s*$/.exec(raw)![0].length;
  const from = existing ? lineFrom + existing.from : range.from + lead;
  const to = existing ? lineFrom + existing.to : range.to - trail;
  const selected = doc.sliceString(from, to);

  let x = 0;
  let y = 0;
  try {
    const coords = view.coordsAtPos(from);
    if (coords) {
      x = coords.left;
      y = coords.bottom + 4;
    }
  } catch {
    // no layout (tests, hidden editor): the editor's own corner will do
  }
  if (!x && !y) {
    const rect = view.dom.getBoundingClientRect();
    x = rect.left;
    y = rect.top + 24;
  }

  const context = view.state.facet(pageContextFacet);
  const asAddress = !existing && selected !== '' && looksLikeAddress(selected);
  openLinkPopover({
    x,
    y,
    space: context.space,
    pagePath: context.pagePath,
    label: existing ? existing.label : asAddress ? '' : selected,
    initial: existing ? existing.target : asAddress ? selected : undefined,
    onApply: (markdown) => {
      let at = from;
      if (doc !== view.state.doc && selected !== '' && view.state.sliceDoc(from, to) !== selected) {
        // The text moved (or went) while the popover was open: find it again.
        at = view.state.doc.toString().indexOf(selected);
        if (at < 0) return;
      }
      at = Math.min(at, view.state.doc.length);
      view.dispatch({
        changes: { from: at, to: Math.min(at + selected.length, view.state.doc.length), insert: markdown },
        selection: EditorSelection.cursor(at + markdown.length),
        scrollIntoView: true,
        userEvent: 'input.format',
      });
    },
    onClose: () => view.focus(),
  });
  return true;
};

export const quoteCommand: Command = (view) => {
  const range = view.state.selection.main;
  // Whole lines: `quoteEdit` counts line starts from position 0 of what it gets.
  const first = view.state.doc.lineAt(range.from);
  const last = view.state.doc.lineAt(range.to);
  // Quoting or unquoting a callout's marker line would leave `[!NOTE]` as text: a callout stays as it is.
  for (let n = first.number; n <= last.number; n++) if (isCalloutMarkerLine(view.state.doc.line(n).text)) return true;
  const text = view.state.doc.sliceString(first.from, last.to);
  const edit = quoteEdit(text, range.from - first.from, range.to - first.from);
  // A table row, a fence or the folio-table line quoted on its own cut its
  // block in two (`> | 1 | 2 |` under a bare header): those lines are skipped.
  const verbatim = (offset: number) => {
    const line = view.state.doc.lineAt(first.from + offset);
    if (isVerbatimLine(view.state, line.number)) return true;
    // The blank line before such a block stays a real one: the quote ends there.
    return line.text.trim() === '' && line.number < view.state.doc.lines && isVerbatimLine(view.state, line.number + 1);
  };
  if (!edit.changes.some((c) => verbatim(c.from))) return dispatchEdit(view, first.from, edit);
  const changes = edit.changes.filter((c) => !verbatim(c.from)).map((c) => ({ from: c.from + first.from, to: c.to + first.from, insert: c.insert }));
  if (changes.length === 0) return true;
  const set = view.state.changes(changes);
  view.dispatch({ changes: set, selection: EditorSelection.single(set.mapPos(range.from, 1), set.mapPos(range.to, 1)), userEvent: 'input.format' });
  view.focus();
  return true;
};

/**
 * Whether the caret (or selection) already sits inside this format — the
 * pressed state of a button. Exported because the pinned toolbar (round 25)
 * shows the same buttons permanently and has to answer the same question.
 */
export function isFormatActive(state: EditorState, kind: InlineFormat): boolean {
  const range = state.selection.main;
  const { start, text } = sliceAround(state, range.from, range.to);
  return formatActiveIn(text, range.from - start, range.to - start, kind);
}

/** The highlight colour under the selection — see `FormatBarOptions.highlightColor`. */
export function highlightColorOf(state: EditorState): PaletteSpelling | null | undefined {
  const range = state.selection.main;
  const { start, text } = sliceAround(state, range.from, range.to);
  return highlightColorAt(text, range.from - start, range.to - start);
}

/** Paint the selection with a palette colour, or take the highlight off (`none`). */
export function highlightColorCommand(pick: HighlightPick): Command {
  return (view) => {
    const color = pick === 'yellow' || pick === 'none' ? null : pick;
    const pieced =
      pick === 'none'
        ? formatPieces(
            view,
            (text, from, to) =>
              formatActiveIn(text, from, to, 'highlight') ? inlineFormatEdit(text, from, to, 'highlight') : { changes: [], selection: { from, to } },
            () => true,
          )
        : formatPieces(view, (text, from, to) => highlightColorEdit(text, from, to, color), (text, from, to) => highlightColorAt(text, from, to) === color);
    if (pieced !== null) return pieced;
    const range = view.state.selection.main;
    const { start, text } = sliceAround(view.state, range.from, range.to);
    const from = range.from - start;
    const to = range.to - start;
    if (pick === 'none') {
      if (!formatActiveIn(text, from, to, 'highlight')) return false;
      return dispatchEdit(view, start, inlineFormatEdit(text, from, to, 'highlight'));
    }
    return dispatchEdit(view, start, highlightColorEdit(text, from, to, pick === 'yellow' ? null : pick));
  };
}

/**
 * The link hotkey, and why it is not ⌘K.
 *
 * ⌘K belongs to the app's quick switcher and taking it here would break the
 * one shortcut every reader already knows. ⌘⌥K was the other candidate and is
 * unbound everywhere, but CodeMirror can only resolve an Alt combination
 * through the *physical* key, and on Windows it refuses to do that for
 * Ctrl+Alt at all (AltGr) — which would leave the binding dead for anyone
 * typing on a Cyrillic layout there, i.e. most of this app's authors.
 * `Mod-Shift-k` resolves everywhere. It costs `deleteLine`, which
 * `defaultKeymap` binds to Shift-Mod-k and which this (Prec.high) keymap now
 * shadows — a deliberate trade: a prose editor needs "make this a link" more
 * than it needs a second way to delete a line.
 */
export const LINK_KEY = 'Mod-Shift-k';

export const FORMAT_KEYMAP: readonly KeyBinding[] = [
  { key: 'Mod-b', run: formatCommand('bold'), preventDefault: true },
  { key: 'Mod-i', run: formatCommand('italic'), preventDefault: true },
  { key: 'Mod-u', run: formatCommand('underline'), preventDefault: true },
  { key: 'Mod-Shift-x', run: formatCommand('strike'), preventDefault: true },
  { key: 'Mod-e', run: formatCommand('code'), preventDefault: true },
  { key: LINK_KEY, run: linkCommand, preventDefault: true },
  { key: 'Mod-\\', run: clearFormatCommand, preventDefault: true },
];

/**
 * The bar over a selection in the document. It was taken out once in favour
 * of the pinned top toolbar alone («covering the document»); the owner asked
 * for it back on 24.09.2026 ("I selected — and the mini editor did not appear"): a
 * selection is where the formatting decision is being made, and the strip at
 * the top is a long way from it on a tall page. It rides a CodeMirror tooltip
 * above the selection (rendered into <body> like every other popup here, so
 * the scroller cannot clip it) and disappears the moment the selection
 * collapses. Table cells keep their own copy (`attachFieldFormatting`): they
 * are outside CodeMirror's selection model.
 */
function tooltipsFor(state: EditorState): readonly Tooltip[] {
  const range = state.selection.main;
  if (range.empty || state.selection.ranges.length > 1) return [];
  if (state.readOnly) return [];
  const canComment = state.facet(commentsBridge)?.canComment === true;
  return [
    {
      pos: range.from,
      end: range.to,
      above: true,
      arrow: false,
      create: (view) => ({
        dom: buildFormatBar({
          quote: true,
          isActive: (kind) => isFormatActive(view.state, kind),
          onFormat: (kind) => formatCommand(kind)(view),
          onClear: () => clearFormatCommand(view),
          onQuote: () => quoteCommand(view),
          onLink: () => linkCommand(view),
          onStatus: () => void insertStatus(view),
          onComment: canComment ? () => void commentOnSelection(view) : undefined,
          onHighlightColor: (pick) => highlightColorCommand(pick)(view),
          highlightColor: () => highlightColorOf(view.state),
        }),
      }),
    },
  ];
}

const formatTooltip = StateField.define<readonly Tooltip[]>({
  create: tooltipsFor,
  update(value, tr) {
    if (
      !tr.docChanged &&
      !tr.selection &&
      !tr.reconfigured &&
      !tr.effects.some((effect) => effect.is(languageChangedEffect))
    ) {
      return value;
    }
    // A match picked by find/replace is a selection too, but the bar would sit on top of the find panel.
    if (tr.isUserEvent('select.search')) return [];
    return tooltipsFor(tr.state);
  },
  provide: (field) => showTooltip.computeN([field], (state) => state.field(field)),
});

/** The selection bar plus the hotkeys behind it; the pinned toolbar shows the same buttons permanently. */
export const formatting: Extension = [formatTooltip, Prec.high(keymap.of([...FORMAT_KEYMAP]))];

/* ------------------------------------------------- plain text-field host -- */

/** Which format a keyboard event asks for, or null. */
export function formatForEvent(event: KeyboardEvent): InlineFormat | null {
  if (!(event.metaKey || event.ctrlKey)) return null;
  const key = event.key.toLowerCase();
  if (event.shiftKey) return key === 'x' ? 'strike' : null;
  if (key === 'b') return 'bold';
  if (key === 'i') return 'italic';
  if (key === 'u') return 'underline';
  if (key === 'e') return 'code';
  return null;
}

/**
 * The edit behind a cell's status button: the selection (padding stays
 * outside) becomes a tag of `color`; a selection that is already exactly one
 * tag is recoloured, an empty or blank one gets nothing.
 */
export function statusEdit(text: string, from: number, to: number, color: StatusColor): FormatEdit {
  const start = Math.max(0, Math.min(from, text.length));
  const end = Math.max(start, Math.min(to, text.length));
  if (text.slice(start, end).trim() === '') return { changes: [], selection: { from: start, to: end } };
  // The whole span the selection covers or crosses (`==word==`, `**x**`, an
  // existing badge), so the badge never lands inside a span's markers.
  const target = statusTarget(text, start, end);
  const existing = parseStatusAt(text.slice(target.from, target.to));
  const label =
    existing && existing.length === target.to - target.from ? existing.label : cleanStatusLabel(target.label);
  if (!label) return { changes: [], selection: { from: start, to: end } };
  const insert = serializeStatus(label, color);
  return {
    changes: [{ from: target.from, to: target.to, insert }],
    selection: { from: target.from, to: target.from + insert.length },
  };
}

export type FieldFormatCommand =
  | { kind: 'format'; format: InlineFormat }
  | { kind: 'clear' }
  | { kind: 'link' }
  | { kind: 'status' }
  | { kind: 'highlight'; pick: HighlightPick };

export interface FieldFormatHandle {
  /** Re-check the selection and show or hide the bar. */
  refresh(): void;
  /** Runs one of the bar's commands on the field — what the pinned top toolbar uses while a cell has focus. */
  exec(command: FieldFormatCommand): void;
  destroy(): void;
}

/**
 * The same bar over a `<textarea>` — the table cell editor. Quote is left out:
 * a cell is one pipe-table row and cannot hold a block construct.
 */
export function attachFieldFormatting(
  field: HTMLTextAreaElement,
  onChange?: () => void,
  pageContext?: () => { space: string; pagePath: string },
  /** Inline comments: offered (button and ⌘⌥M) only while `can()` holds; `start` gets the selection in the field's text. */
  comment?: { can(): boolean; start(range: { from: number; to: number }): void },
): FieldFormatHandle {
  let bar: HTMLElement | null = null;

  const selection = () => ({
    from: field.selectionStart ?? 0,
    to: field.selectionEnd ?? 0,
  });

  /** Every command here is the same three lines: a pure edit, applied. */
  const run = (edit: FormatEdit) => {
    field.value = applyFormatEdit(field.value, edit);
    field.setSelectionRange(edit.selection.from, edit.selection.to);
    field.focus();
    onChange?.();
    show();
  };

  const apply = (kind: InlineFormat) => {
    const { from, to } = selection();
    run(inlineFormatEdit(field.value, from, to, kind));
  };

  const clearField = () => {
    const { from, to } = selection();
    run(clearFormatEdit(field.value, from, to));
  };

  // A cell renders links like any other inline markup (gfm-table's parseInline
  // has a `link` token), so the button belongs here too. No hotkey: the cell's
  // own keydown handler routes only what `formatForEvent` knows.
  const applyLink = () => {
    const { from, to } = selection();
    const raw = field.value.slice(from, to);
    const around = !raw.includes('\n') ? linkAround(field.value, from, to) : null;
    if (around?.kind === 'partial') return;
    const existing = around?.kind === 'inside' ? around.span : null;
    // Several lines cannot be one link: keep the placeholder form for those.
    if (!pageContext || raw.includes('\n') || (!existing && !/\S/.test(raw))) return run(linkEdit(field.value, from, to));
    const lead = /^\s*/.exec(raw)![0].length;
    const trail = /\s*$/.exec(raw)![0].length;
    const selected = raw.trim();
    const asAddress = !existing && looksLikeAddress(selected);
    hide();
    openFieldLinkPopover(
      field,
      existing ? { from: existing.from, to: existing.to } : { from: from + lead, to: to - trail },
      pageContext(),
      {
        label: existing ? existing.label : asAddress ? '' : selected,
        initial: existing ? existing.target : asAddress ? selected : undefined,
        onDone: () => onChange?.(),
      },
    );
  };

  // A cell has no popover to edit a tag in, so the button opens the colour
  // swatches instead and the pick writes `:status[label]{color=…}`. A selection
  // that already is one tag only changes its colour.
  const openStatusColors = () => {
    const anchor = bar?.querySelector<HTMLElement>('[aria-label="' + t('format.status') + '"]') ?? field;
    const rect = anchor.getBoundingClientRect();
    const at = selection();
    openMenu({
      x: rect.left,
      y: rect.bottom + 4,
      ariaLabel: t('statusTag.color'),
      takeFocus: false,
      items: [
        {
          kind: 'custom',
          render(host, api) {
            host.className = 'folio-swatch-row';
            host.append(
              buildPaletteSwatches({
                use: 'status',
                label: t('statusTag.color'),
                current: null,
                register: api.register,
                onPick: (choice) => {
                  if (choice === 'none') return;
                  field.setSelectionRange(at.from, at.to);
                  run(statusEdit(field.value, at.from, at.to, choice));
                },
              }).el,
            );
          },
        },
      ],
    });
  };

  const applyHighlight = (pick: HighlightPick) => {
    const at = selection();
    if (pick === 'none') {
      if (formatActiveIn(field.value, at.from, at.to, 'highlight')) apply('highlight');
      return;
    }
    run(highlightColorEdit(field.value, at.from, at.to, pick === 'yellow' ? null : pick));
  };

  const hide = () => {
    bar?.remove();
    bar = null;
  };

  const show = () => {
    const { from, to } = selection();
    if (from === to || !field.isConnected) return hide();

    hide();
    bar = buildFormatBar({
      quote: false,
      isActive: (kind) => formatActiveIn(field.value, from, to, kind),
      onFormat: apply,
      onClear: clearField,
      onLink: applyLink,
      onStatus: openStatusColors,
      onComment: comment?.can() ? startComment : undefined,
      onHighlightColor: applyHighlight,
      highlightColor: () => {
        const at = selection();
        return highlightColorAt(field.value, at.from, at.to);
      },
    });
    bar.classList.add('cm-folio-format--field');
    bar.style.position = 'fixed';
    bar.style.zIndex = '1200';
    document.body.appendChild(bar);

    const anchor = field.getBoundingClientRect();
    const size = bar.getBoundingClientRect();
    const left = Math.max(8, Math.min(anchor.left, window.innerWidth - size.width - 8));
    const above = anchor.top - size.height - 6;
    bar.style.left = `${Math.round(left)}px`;
    bar.style.top = `${Math.round(above >= 8 ? above : anchor.bottom + 6)}px`;
  };

  const startComment = () => {
    const { from, to } = selection();
    if (from !== to) comment?.start({ from, to });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === '\\') {
      event.preventDefault();
      event.stopPropagation();
      clearField();
      return;
    }
    if (comment?.can() && isCommentShortcut(event)) {
      event.preventDefault();
      event.stopPropagation();
      startComment();
      return;
    }
    const kind = formatForEvent(event);
    if (!kind) return;
    event.preventDefault();
    event.stopPropagation();
    apply(kind);
  };

  // `selectionchange` on the document is the only event that fires for every
  // way a text field's selection can move; the rest are best-effort nudges.
  const onSelectionChange = () => {
    if (document.activeElement === field) show();
  };

  field.addEventListener('keydown', onKeyDown);
  field.addEventListener('mouseup', show);
  field.addEventListener('input', show);
  document.addEventListener('selectionchange', onSelectionChange);

  return {
    refresh: show,
    exec(command) {
      if (command.kind === 'format') apply(command.format);
      else if (command.kind === 'clear') clearField();
      else if (command.kind === 'link') applyLink();
      else if (command.kind === 'status') openStatusColors();
      else applyHighlight(command.pick);
    },
    destroy() {
      field.removeEventListener('keydown', onKeyDown);
      field.removeEventListener('mouseup', show);
      field.removeEventListener('input', show);
      document.removeEventListener('selectionchange', onSelectionChange);
      hide();
    },
  };
}

export { INLINE_MARKS, BG_TOKENS };
