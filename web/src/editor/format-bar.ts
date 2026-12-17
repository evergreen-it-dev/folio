/**
 * The pure half of the floating formatting toolbar: the bar itself (plain DOM)
 * and the same bar over a `<textarea>`, the table cell editor. No editor
 * library, so the cell session can use it; the CodeMirror tooltip, commands and
 * keymap are in `format-toolbar.ts`, which also re-exports all of this.
 */
import { looksLikeAddress, openFieldLinkPopover } from './link-popover';
import { linkAround } from './link-span';
import { BG_TOKENS } from '../markdown/tableSyntax';
import { resolvePaletteToken, type PaletteSpelling, type PaletteToken } from '@shared/palette';
import { buildPaletteSwatches } from './palette-swatches';
import {
  INLINE_MARKS,
  applyFormatEdit,
  nextEmptyPair,
  pairIsEmpty,
  type EmptyPair,
  formatActiveIn,
  highlightColorAt,
  highlightColorEdit,
  clearFormatEdit,
  inlineFormatEdit,
  linkEdit,
  statusTarget,
  type FormatEdit,
  type InlineFormat,
} from './format';
import { createIcon, type IconName } from './icons';
import { t } from './i18n';
import { openMenu, type MenuEntry } from './popup-menu';
import { cleanStatusLabel, parseStatusAt, serializeStatus, type StatusColor } from '@shared/status';
import { isCommentShortcut } from './comment-shortcut';


/** Everything the bar can offer: the toggles, plus the two block-ish commands. */
export type BarCommand = InlineFormat | 'quote' | 'link' | 'status' | 'comment' | 'clear';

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

/** ⇧⌘K / ⇧Ctrl+K: "make this a link", the key the text editor has (`LINK_KEY`). */
export function isLinkShortcut(event: KeyboardEvent): boolean {
  return (event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k';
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
  /** A button pressed at a caret left an empty marker pair (`****`) that is still empty and still holds the caret — not yet worth writing anywhere. */
  emptyPairPending(): boolean;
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

  /**
   * The empty pair a button wrote at a caret (`****`). It stays while the caret
   * is between its markers and nothing is typed; leaving it (a caret move,
   * blur, Tab, Enter, Escape, closing the cell) takes it out again, so a cell
   * never keeps `****` that Reading prints as it is. Until then the owner of
   * the field can ask `emptyPairPending` and hold off writing the text away.
   */
  let pair: EmptyPair | null = null;
  const pending = () => pair !== null && pairIsEmpty(field.value, pair);
  const dropPair = (keepFocus: boolean) => {
    if (!pair || !pending()) {
      pair = null;
      return;
    }
    const gone = pair;
    pair = null;
    const caret = field.selectionStart ?? 0;
    const size = gone.to - gone.from;
    field.value = field.value.slice(0, gone.from) + field.value.slice(gone.to);
    if (keepFocus) {
      const at = caret <= gone.from ? caret : caret >= gone.to ? caret - size : gone.from;
      field.setSelectionRange(at, at);
    }
    onChange?.();
  };

  /** Every command here is the same three lines: a pure edit, applied. */
  const run = (edit: FormatEdit) => {
    const { from: was, to: wasTo } = selection();
    pair = was === wasTo ? nextEmptyPair(pair, edit, field.value) : null;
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
    // A caret alone opens the popover too (⇧⌘K), as in the text; a blank selection keeps the placeholder.
    if (!pageContext || raw.includes('\n') || (!existing && raw !== '' && !/\S/.test(raw))) return run(linkEdit(field.value, from, to));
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
    // Before whatever the cell does with the key (commit, move on, close): the pair must be gone by then.
    if (event.key === 'Escape' || event.key === 'Tab' || event.key === 'Enter') dropPair(event.key === 'Enter');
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
    if (isLinkShortcut(event)) {
      event.preventDefault();
      event.stopPropagation();
      applyLink();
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
    if (document.activeElement !== field) return;
    if (pair && pending()) {
      const { from, to } = selection();
      if (from !== to || from !== pair.from + pair.open.length) dropPair(true);
    }
    show();
  };
  const onBlur = () => dropPair(false);

  field.addEventListener('keydown', onKeyDown);
  field.addEventListener('blur', onBlur);
  field.addEventListener('mouseup', show);
  field.addEventListener('input', show);
  document.addEventListener('selectionchange', onSelectionChange);

  return {
    refresh: show,
    emptyPairPending: pending,
    exec(command) {
      if (command.kind === 'format') apply(command.format);
      else if (command.kind === 'clear') clearField();
      else if (command.kind === 'link') applyLink();
      else if (command.kind === 'status') openStatusColors();
      else applyHighlight(command.pick);
    },
    destroy() {
      field.removeEventListener('keydown', onKeyDown);
      field.removeEventListener('blur', onBlur);
      field.removeEventListener('mouseup', show);
      field.removeEventListener('input', show);
      document.removeEventListener('selectionchange', onSelectionChange);
      dropPair(false);
      hide();
    },
  };
}

export { INLINE_MARKS, BG_TOKENS };
