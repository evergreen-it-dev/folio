/**
 * The cell session (stage 4, step 7): everything that happens between a cell
 * opening for editing and its text reaching the table. `beginEdit` and the
 * field's own undo, the draft rescue, the focus a commit or an insert asks
 * for, comment-on-selection and pasted-image uploads.
 *
 * The session knows the editor only through `TableHost`. Its state (the open
 * cells, rescued drafts, the pending insert) lives here and nowhere else;
 * `table-widget.ts` reaches it through the exports below. The session registers
 * itself as the `ui/` hooks on load (see `hooks.ts`): `table-widget.ts` imports
 * this module, so that happens before any widget renders and so before `ui/`
 * can call a hook.
 */
import {
  BULLET,
  HEADER_ROW,
  TASK_OPEN,
  cellRawToText,
  cellTextToRaw,
  enterSplit,
  insertRow,
  cellBlockEdit,
  cellListEdit,
  listContinuation,
  parseCellLine,
  riskyLinkSpan,
  sanitizeCellPaste,
  setCell,
  shiftCellIndent,
  type GfmTable,
} from '../model/gfm-table';
import {
  linkOverSelectionEdit,
  pastedUrl,
  applyFormatEdit,
  inlineFormatEdit,
} from '../../format';
import {
  imageCaption,
  isImageFile,
  markdownFor,
  placeholderFor,
  replacePlaceholderEdit,
  uploadFailure,
} from '../../upload-text';
import { clipboardText } from './clipboard-grid';
import { CELL_WRITE_LOST, cellHeld, holdCell, reportLostWrite } from '../../cell-hold';
import { trackRange } from '../../refind';
import { openFieldLinkPopover } from '../../link-popover';
import { knownPageLink, pageRefOf, resolvePageLink } from '../../page-link';
import { attachFieldFormatting, formatForEvent, isLinkShortcut } from '../../format-bar';
import { CELL_COMMAND_EVENT, type CellCommand } from '../../cell-command';
import { t } from '../../i18n';
import { relocateCell } from '../model/table-relocate';
import { mergeCellText } from '../model/cell-merge';
import { attachEmojiInput, openEmojiPicker } from '../../emoji-popover';
import { cellSelectionInSource } from '../table-cell-comment';
import { openMenu, type MenuHandle } from '../../popup-menu';
import {
  horizontalMove,
  verticalMove,
  type CellMove,
  type CellRef,
} from '../model/table-nav';
import type { TableHost } from '../host';
import { writeRange, paintSelection } from './selection';
import {
  revealCell,
  applyEdit,
  isRendering,
  findCell,
  gridSize,
  isLiveWrite,
} from './edit';
import { provideTableUiHooks, type FocusMode } from './hooks';
import { CELL_VALUE_CHANGED, isFieldComposing, lineAround, createCellInput } from './cell-field';
import { resolveAssetSrc } from '../../paths';
import { openCellStartPopover } from './start-popover';
import { openCellStatusPopover } from './cell-status';
import { CELL_IMAGE_EVENT, openCellImagePanel, type CellImageDetail } from './cell-image';
import { orderedMarkerLine } from './cell';

/** The marker a list item starts with inside a cell field (bullet, task box, number). */
const LIST_MARKER_PREFIX = /^[ \t]*(?:[•·◦]|\[[ xX]\]|\d+[.)])[ \t]+/;

/**
 * A freshly inserted table asks to be opened for editing. The request is
 * consumed by the widget that mounts at that position, which is the one the
 * slash command just created.
 */
let pendingInsert: { from: number; at: number; focus: CellRef } | null = null;
const INSERT_FOCUS_WINDOW_MS = 2000;

export function requestTableFocus(from: number, focus: CellRef = { row: HEADER_ROW, col: 0 }): void {
  pendingInsert = { from, at: Date.now(), focus };
}

/* ---------------------------------------------------------- draft rescue -- */

/*
 * Round 28 (QA-3). A cell editor is a `<textarea>` living inside the widget's
 * DOM, and until it commits, what the author typed exists ONLY there. That was
 * fine as long as the only way to end an edit was to move focus, because the
 * browser fires `blur` first and the commit runs while CodeMirror is idle.
 *
 * It is not fine when something else tears the widget down while the cell is
 * still open — switching to source mode is the loud case (`modeCompartment`
 * reconfigures the SAME view, so nothing else in the app notices), but so are
 * a language change, a remote edit landing on the table, and every table
 * toolbar button, which suppresses the field's blur on purpose so the grid
 * still knows which cell it is acting on.
 *
 * All of those go through `EditorView.update`, and there the draft is caught
 * between two walls:
 *
 *  - Anything CodeMirror calls us from — `updateDOM`, `destroy` — runs inside
 *    `DocView.updateInner`, where `view.dispatch` is illegal ("Calls to
 *    EditorView.update are not allowed while an update is in progress") and
 *    `view.posAtDOM` reads a half-rebuilt `docView` (that is the
 *    `Cannot read properties of undefined (reading 'dom')` the QA run saw).
 *  - The `blur` the teardown provokes is later still: Blink drops focus in
 *    `WillRemoveChild`, i.e. from inside the very same `updateInner`, and it
 *    does it while the node is still attached — which is why the old
 *    `if (field.isConnected)` guard let it straight through.
 *
 * So the draft is *rescued*, not committed, at the point where it still
 * exists: `render` (about to replace the widget's children) and
 * `TableWidget.destroy` (called by `destroyDropped`, ahead of the `sync` that
 * detaches the node) both hand it to `keep` below, which closes the editor —
 * making the blur that follows a no-op — and parks the value. `rescueExtension`
 * then writes it from an update listener, which CodeMirror runs after
 * `updateState` is back to Idle and the DOM is whole again.
 *
 * The one thing the listener cannot recompute is *where* the table was: by
 * then the widget may be gone from the document. So a session remembers the
 * position `posAtDOM` gave while the view was idle, the listener re-reads it
 * on every update the editor survives, and a rescue maps it through the
 * changes of the update that killed it.
 */

interface CellSession {
  host: TableHost;
  wrap: HTMLElement;
  ref: CellRef;
  /**
   * Cell markdown as the editor opened; an unchanged draft is not worth rescuing.
   * A cell that writes on every keystroke (`live`) keeps it equal to what the
   * document has, so the draft that is only in the field is the one to rescue.
   */
  original: string;
  /** Live writing wrote to the document, leaving the columns unaligned: closing the cell must align them. */
  dirty: boolean;
  /** Set when the cell writes on every keystroke (the `tableLiveWrite` flag). */
  live: { remote(raw: string): void } | null;
  /** The table's document position, or null while we have had no safe chance to read it. */
  anchor: number | null;
  /** The draft as markdown, read straight off the field. */
  read: () => string;
  /** The draft as the field shows it, for handing back to the author. */
  text: () => string;
  /** `beginEdit`'s own teardown: settles the editor so the coming blur does nothing. */
  close: () => void;
}

interface RescuedDraft {
  wrap: HTMLElement;
  ref: CellRef;
  value: string;
  anchor: number;
}

/** At most one open cell editor per grid — it is the focused element. */
const openCells = new Map<HTMLElement, CellSession>();
/** At most one rescued draft per view, for the same reason. */
const rescuedDrafts = new WeakMap<TableHost, RescuedDraft>();

function safePosAtDOM(host: TableHost, dom: HTMLElement): number | null {
  if (!dom.isConnected) return null;
  try {
    return host.positionOf(dom);
  } catch {
    return null;
  }
}

/** Register an open cell editor so a teardown can save what is in it. */
function trackCell(session: CellSession): void {
  openCells.set(session.wrap, session);
}

function untrackCell(wrap: HTMLElement): void {
  openCells.delete(wrap);
}

/**
 * Close the cell editor open on this grid, if any, and park its draft for
 * `tableCellRescue` to write. Safe to call from inside a CodeMirror update:
 * it touches nothing but the widget's own DOM.
 */
export function rescueCellDraft(wrap: HTMLElement): void {
  const session = openCells.get(wrap);
  if (!session) return;
  const value = session.read();
  const { anchor, ref, host } = session;
  session.close(); // also untracks, and settles the editor against the blur
  // A live cell's text is in the document already: with nothing else in the field only the
  // alignment is left, and that must never be written from here (the table may be gone, or
  // another one stand where it was).
  if (session.live ? value === session.original : value === session.original && !session.dirty) return;
  if (anchor === null) return;
  rescuedDrafts.set(host, { wrap, ref, value, anchor });
}

/**
 * After every editor update, once the view is idle again: keeps the open
 * cells' positions current and writes the rescued draft. `mapPos` carries a
 * document position through the changes of the update.
 */
export function settleAfterUpdate(host: TableHost, mapPos: (pos: number) => number): void {
  for (const session of openCells.values()) {
    if (session.host !== host) continue;
    const at = safePosAtDOM(host, session.wrap);
    if (at !== null) session.anchor = at;
  }

  const draft = rescuedDrafts.get(host);
  if (!draft) return;
  rescuedDrafts.delete(host);
  applyEdit(
    host,
    draft.wrap,
    (table) => setCell(table, draft.ref.row, draft.ref.col, draft.value),
    {
      at: mapPos(draft.anchor),
      // A grid that is still on screen has usually just opened a cell of
      // its own (a toolbar `+` asks for one). Rewriting the table would close
      // it again and leave the author nowhere, so hand that cell back.
      focus: openCells.get(draft.wrap)?.ref
    },
  );
}

/*
 * A collaborator's change while a cell is open (step 9). The grid is redrawn
 * from the new table, but the open field is not thrown away with it, unless
 * it has to be:
 *
 *  - The cell is found again by comparing the table as drawn with the table as
 *    it is now (`relocateCell`), not by the address it opened with: rows and
 *    columns that came or went before it move it, and the draft is written into
 *    whatever cell it is in the end.
 *  - Its row or column was deleted or moved, or it cannot be told from a twin
 *    (`relocateCell`): the cell closes and writes nothing. A draft the author had
 *    typed is offered back through a toast with a Copy button; it must not land
 *    in a neighbour.
 *  - Its own text was changed remotely: if the author had typed nothing, the
 *    cell closes and shows the collaborator's text; if there is a draft, the
 *    field stays open and keeps it, and the commit overwrites the remote text,
 *    the same rule as before (the later write wins).
 *  - Anything else (another cell, rows and columns elsewhere): the field stays
 *    open with its draft, caret and composition, in the same DOM node.
 *
 * Returns the cell's new address when the field is to be kept, null otherwise
 * (nothing open, or it was closed here). `render` then moves the field into the
 * redrawn grid without removing it from the page (`graft.ts`).
 */
/** The markdown of one cell of a table; '' for an address the table does not have. */
function rawAt(table: GfmTable, ref: CellRef): string {
  return (ref.row === HEADER_ROW ? table.header[ref.col] : table.rows[ref.row]?.[ref.col]) ?? '';
}

function keepOpenCell(host: TableHost, wrap: HTMLElement, before: GfmTable | null, after: GfmTable): CellRef | null {
  const session = openCells.get(wrap);
  if (!session) return null;
  // One keystroke of this very cell, written by `live` below: the cell is where
  // it was, and the document now has what the field holds.
  if (session.live && isLiveWrite(host)) {
    session.original = rawAt(after, session.ref);
    return { row: session.ref.row, col: session.ref.col };
  }
  // `before` is null when the table that was drawn here is gone (the element is
  // being given to another one): there is nothing to follow.
  const moved = before ? relocateCell(before, after, session.ref) : null;
  if (!moved) {
    // No cell to put the draft in, and none may be guessed. A draft that says
    // something is handed back to the author through the toast.
    const draft = session.text();
    const typed = session.read() !== session.original;
    session.close();
    if (typed) {
      host.toast(t('table.openCellRemoved'), {
        label: t('table.copyDraft'),
        run: () => void navigator.clipboard?.writeText(draft).catch(() => undefined),
      });
    }
    return null;
  }
  if (session.live) {
    // The cell's text is in the document already: a change to it (a collaborator's, an undo) goes into the field.
    if (moved.textChanged) session.live.remote(rawAt(after, moved));
    session.ref.row = moved.row;
    session.ref.col = moved.col;
    return { row: moved.row, col: moved.col };
  }
  if (moved.textChanged && session.read() === session.original) {
    session.close();
    return null;
  }
  session.ref.row = moved.row;
  session.ref.col = moved.col;
  return { row: moved.row, col: moved.col };
}

/** What `ui/` asks of the cell session; see `hooks.ts`. */
provideTableUiHooks({ beginEdit, rescueCellDraft, applyPendingFocus, keepOpenCell });

/** Start an inline comment on the selected text of an open cell: anchored to its range in the table's markdown source. */
function commentOnCellText(
  host: TableHost,
  wrap: HTMLElement,
  ref: CellRef,
  value: string,
  selected: { from: number; to: number },
): void {
  const bridge = host.comments();
  const at = safePosAtDOM(host, wrap);
  const range = bridge?.canComment && at !== null ? host.readTable(at) : null;
  // Offsets into a quoted table's source would be off by its prefixes: no comment anchors there.
  if (!bridge || !range || range.prefix) return;
  const found = cellSelectionInSource(range.text, ref, value, selected.from, selected.to);
  if (found) bridge.onStart({ from: range.from + found.from, to: range.from + found.to });
}

/** Upload pasted image files into an open cell; see the field's paste handler. */
async function pasteCellImages(host: TableHost, field: HTMLTextAreaElement, files: readonly File[], autosize: () => void): Promise<void> {
  const upload = host.uploader();
  for (const file of files) {
    const placeholder = placeholderFor(file.name);
    if (field.isConnected) {
      const start = field.selectionStart ?? field.value.length;
      field.setRangeText(placeholder, start, field.selectionEnd ?? start, 'end');
      autosize();
    }
    let markdown = '';
    try {
      markdown = markdownFor(file.name, await upload(file), true);
    } catch (error) {
      if (host.isAlive()) host.toast(uploadFailure(error, file.name));
    }
    if (field.isConnected && field.value.includes(placeholder)) {
      const at = field.value.indexOf(placeholder);
      field.setRangeText(markdown, at, at + placeholder.length, 'end');
      autosize();
      continue;
    }
    // The cell was committed meanwhile: the placeholder is in the document now.
    if (!host.isAlive()) return;
    const edit = replacePlaceholderEdit(host.docText(), placeholder, markdown);
    if (edit) host.write(edit);
  }
}

export function beginEdit(
  host: TableHost,
  wrap: HTMLElement,
  cell: HTMLTableCellElement,
  focus: FocusMode = 'all',
): void {
  if (cell.querySelector('.cm-md-cellinput')) return;
  const content = cell.querySelector<HTMLElement>('.cm-md-cell');
  if (content) content.hidden = true;

  const raw = cell.dataset.raw ?? '';
  const row = Number(cell.dataset.row);
  const col = Number(cell.dataset.col);
  // Behind a flag (default off): the cell writes into the document on every
  // keystroke, and the document's own undo is the cell's undo. Everything the
  // field does for itself (the history below, the draft rescue) is for the
  // other way and stays as it is.
  const live = host.flag('tableLiveWrite') && !host.readOnly;
  const pageCtx = host.pageContext();
  const field = createCellInput(raw, row, col, (src) =>
    resolveAssetSrc(src, pageCtx.space, pageCtx.pagePath, pageCtx.shareToken, pageCtx.attachment),
  );
  cell.appendChild(field);

  /* --------------------------------------------------- in-cell undo/redo -- */
  /*
   * The field is a `contenteditable` div living inside the widget, outside
   * the document's content element (see the module doc above) — CodeMirror's own
   * `undoKeymap` never sees a keystroke typed in here, which is why
   * Ctrl+Z did nothing at all while a cell was open. This keeps a small
   * linear history of the field's own text: one entry for the value the cell
   * opened with, one more each time a burst of typing settles (debounced, so
   * a fast run of keystrokes undoes as one step) or a discrete edit lands
   * through `setRangeText` (Enter, paste, emoji, the mini-slash, the bold/
   * italic toolbar — anything that is not raw contenteditable typing).
   *
   * Once that local history is exhausted — back to how the cell looked when
   * it opened, nothing left to undo inside it — the key is handed to the
   * document's own undo/redo instead of doing nothing, after committing
   * whatever (by then unchanged) value is left, so the very next Ctrl+Z
   * removes this cell's last commit rather than repeating a no-op.
   */
  const HISTORY_LIMIT = 50;
  const SNAPSHOT_DEBOUNCE_MS = 300;
  let cellHistory = [field.value];
  let cellHistoryIndex = 0;
  let snapshotTimer: ReturnType<typeof setTimeout> | null = null;

  const captureSnapshot = () => {
    if (live || cellHistory[cellHistoryIndex] === field.value) return;
    cellHistory = cellHistory.slice(0, cellHistoryIndex + 1);
    cellHistory.push(field.value);
    cellHistoryIndex = cellHistory.length - 1;
    if (cellHistory.length > HISTORY_LIMIT) {
      cellHistory.shift();
      cellHistoryIndex--;
    }
  };

  const scheduleSnapshot = () => {
    if (live) return;
    if (snapshotTimer) clearTimeout(snapshotTimer);
    snapshotTimer = setTimeout(() => {
      snapshotTimer = null;
      captureSnapshot();
    }, SNAPSHOT_DEBOUNCE_MS);
  };

  const flushSnapshot = () => {
    if (snapshotTimer) {
      clearTimeout(snapshotTimer);
      snapshotTimer = null;
    }
    captureSnapshot();
  };

  // Every *discrete* programmatic edit (Enter, paste, emoji, slash picks,
  // the formatting toolbar) goes through the field's own `setRangeText` —
  // wrapping it here, rather than teaching each caller about history, is
  // what makes those count as one undo step apiece instead of being lost or
  // folded into whatever the debounce happens to be doing.
  type SetRangeTextFn = (replacement: string, start?: number, end?: number, mode?: SelectionMode) => void;
  const nativeSetRangeText = field.setRangeText as unknown as SetRangeTextFn;
  field.setRangeText = ((replacement: string, start?: number, end?: number, mode?: SelectionMode) => {
    nativeSetRangeText(replacement, start, end, mode);
    captureSnapshot();
  }) as HTMLTextAreaElement['setRangeText'];

  const applyHistoryValue = (next: string) => {
    field.value = next;
    const at = field.value.length;
    field.setSelectionRange(at, at);
  };

  /** Undoes one step inside the cell; false once its own history is spent. */
  const cellUndo = (): boolean => {
    flushSnapshot();
    if (cellHistoryIndex === 0) return false;
    cellHistoryIndex--;
    applyHistoryValue(cellHistory[cellHistoryIndex]);
    return true;
  };

  /** Redoes one step inside the cell; false once its own history is spent. */
  const cellRedo = (): boolean => {
    if (cellHistoryIndex >= cellHistory.length - 1) return false;
    cellHistoryIndex++;
    applyHistoryValue(cellHistory[cellHistoryIndex]);
    return true;
  };

  /**
   * Nothing to size: the field is a contenteditable block, as tall as its
   * content by itself. This used to pin `height` to `scrollHeight` — right
   * for the `<textarea>` the field once was, wrong for a `content-box` div,
   * whose `scrollHeight` already includes the padding: the padding was
   * counted twice, every cell grew by 11px the moment it was opened, and the
   * row-insert line was left hanging where the row USED to end (the owner,
   * 29.09.2026: "the line along the bottom of the cell moved — simply because
   * the current cell became taller"). Kept as a function because its callers are also
   * the places where the content just changed.
   */
  const autosize = () => {
    if (field.style.height) field.style.height = '';
  };

  // Attached before the grid's own key handling: while the emoji dropdown is
  // open it swallows Enter/Tab/arrows so they never reach cell navigation.
  const emoji = attachEmojiInput(field, host.emojiFavourites());
  const formatting = attachFieldFormatting(field, autosize, () => host.pageContext(), {
    can: () => host.comments()?.canComment === true,
    start: (selected) => commentOnCellText(host, wrap, { row: Number(cell.dataset.row), col: Number(cell.dataset.col) }, field.value, selected)
  });
  let slash: MenuHandle | null = null;

  field.focus();
  if (focus === 'all') {
    field.select();
  } else {
    const at = Math.max(0, Math.min(focus, field.value.length));
    field.setSelectionRange(at, at);
  }
  autosize();

  let settled = false;
  const ref: CellRef = { row: Number(cell.dataset.row), col: Number(cell.dataset.col) };

  const close = () => {
    settled = true;
    untrackCell(wrap);
    slash?.close();
    formatting.destroy();
    emoji.destroy();
    field.remove();
    // Looked up now: a remote edit may have swapped the cell's drawing under the field.
    const shown = cell.querySelector<HTMLElement>('.cm-md-cell');
    if (shown) shown.hidden = false;
  };

  // The draft this field holds is now the only copy of it — see the
  // draft-rescue section for what happens when the grid dies before a commit.
  // Only if the field survived being opened: `field.focus()` above blurs
  // whichever cell was open before, and that commit rewrites the table, which
  // rebuilds the grid — and this field with it — before we ever get here.
  // The cell's value as opened. A commit that ends with the same value must
  // not touch the document at all (08.09.2026, owner: "it gets in the way"): applyEdit
  // re-serializes the WHOLE table, and serializeGfmTable re-pads every column,
  // so an unpadded table produced a real document change — and therefore an
  // undo-stack entry — for merely Tab-ing through cells.
  const originalValue = cellTextToRaw(field.value);
  /** The cell's text a collaborator (or an undo) changed in the document, put into the field with the caret carried through it. */
  let merging = false;
  const remote = (next: string) => {
    const base = cellRawToText(cellSession.original);
    cellSession.original = next;
    // A composition is the IME's until it ends: the latest text waits (from the base the first
    // change started at) and is merged in by `writeLive`, before the composed text is written.
    if (isFieldComposing(field)) {
      heldBase ??= base;
      return;
    }
    mergeRemote(base, next);
  };
  let heldBase: string | null = null;
  const mergeRemote = (baseText: string, nextRaw: string) => {
    const text = cellRawToText(nextRaw);
    if (text === field.value) return;
    const focused = field.ownerDocument.activeElement === field;
    const merged = mergeCellText(field.value, baseText, text, {
      from: field.selectionStart ?? 0,
      to: field.selectionEnd ?? 0,
    });
    merging = true;
    try {
      field.value = merged.value;
      if (focused) field.setSelectionRange(merged.from, merged.to);
    } finally {
      merging = false;
    }
    autosize();
    formatting.refresh();
  };

  const cellSession: CellSession = {
    host,
    wrap,
    ref,
    original: originalValue,
    dirty: false,
    live: live ? { remote } : null,
    anchor: isRendering() ? null : safePosAtDOM(host, wrap),
    read: () => cellTextToRaw(field.value),
    text: () => field.value,
    close
  };
  if (field.isConnected) trackCell(cellSession);

  /*
   * TODO(step-11): known, left as they are while the flag is off (review of step 10):
   *  - 4: a keystroke that races a collaborator deleting the cell's row can leave a stray
   *    character where the row was.
   *  - 7: Ctrl+Z inside an open live cell keeps undoing earlier edits elsewhere in the document
   *    while the viewport is held, so they are invisible; with the flag off the cell closes first.
   *  - 8: latency: keypress-to-paint median 33 ms on 3x3 and ~50-66 ms on 60x8 because the whole
   *    grid re-renders per keystroke; measure 200+ rows before enabling.
   *  - 9: a body row made only of dashes (`| - |`) matches DELIMITER_LINE, so it is not written
   *    live until the cell closes; nothing is lost.
   *  - 10: a browser that sends neither compositionend nor a non-composing input leaves the field
   *    marked composing: no live writes, and the commit then overwrites remote edits to that cell.
   */
  /**
   * One write of the cell into the document, after each change of the field's
   * text (typing, a paste, Enter, a toolbar command; a composition once it
   * ends). The cell's line only: aligning the columns on every keystroke would
   * rewrite every row of the table while the longest cell grows, and is left
   * for when the cell closes (`dirty`).
   */
  const writeLive = () => {
    // A button pressed at a caret wrote `****` and nothing more: not worth a write (nor a flicker for collaborators, nor an undo step).
    if (!live || settled || merging || isFieldComposing(field) || formatting.emptyPairPending()) return;
    if (heldBase !== null) {
      const base = heldBase;
      heldBase = null;
      mergeRemote(base, cellSession.original);
    }
    const value = cellTextToRaw(field.value);
    if (value === cellSession.original) return;
    if (applyEdit(host, wrap, (table) => setCell(table, ref.row, ref.col, value), { live: true })) cellSession.dirty = true;
  };
  if (live) {
    field.addEventListener(CELL_VALUE_CHANGED, writeLive);
    // The document's undo restores the selection from before the change and
    // scrolls to it: the caret waits under the table, not inside it.
    if (isRendering()) queueMicrotask(() => field.isConnected && host.placeCaretBelow(wrap));
    else host.placeCaretBelow(wrap);
  }

  const commit = (move: CellMove | null) => {
    if (settled) return;
    const value = cellTextToRaw(field.value);
    close();

    const clicked = readPendingFocus(wrap);
    const target = move ? (move.kind !== 'exit' ? { row: move.row, col: move.col } : null) : clicked?.ref ?? null;
    const mode: FocusMode = move ? 'all' : clicked?.mode ?? 'all';
    if (target) {
      wrap.dataset.focusRow = String(target.row);
      wrap.dataset.focusCol = String(target.col);
      wrap.dataset.focusMode = String(mode);
    }

    // Nothing typed and no structural move: leave the document (and the undo
    // stack) untouched, and hand focus on to the next cell directly.
    // A cell written live is changed only if the field is ahead of the document
    // (an unfinished composition) or the columns still have to be aligned.
    const unchanged = value === cellSession.original && !cellSession.dirty && move?.kind !== 'newRow';

    // The viewport is held, not left to follow the caret: the dispatch carries
    // no selection change, so CodeMirror has no anchor and pins the scroller to
    // the bottom of the document — "Tab in the last cell throws the page
    // somewhere else". Once the held offsets are back, only the new cell is
    // brought into view, and only if it is outside the viewport.
    const wrote = unchanged
      ? false
      : applyEdit(host, wrap, (table) => {
          const next = setCell(table, ref.row, ref.col, value);
          return move?.kind === 'newRow' ? insertRow(next, move.row - 1) : next;
        }, { joinUndo: live && cellSession.dirty && move?.kind !== 'newRow' });
    if (wrote && target && move?.kind === 'newRow') revealCell(wrap, target);
    if (wrote) return; // updateDOM re-renders and picks the pending focus up

    clearPendingFocus(wrap);
    const next = target && findCell(wrap, target);
    // A clicked cell is already opening (its `beginEdit` is what blurred this
    // one): `beginEdit` finds its field and returns — the point is only that
    // focus is NOT handed back to the view from under it.
    if (next) {
      beginEdit(host, wrap, next, mode);
      if (move && target) revealCell(wrap, target);
    } else host.focus();
  };

  /**
   * Close the cell and hand focus back to the view, WITHOUT going through
   * `commit`/`applyEdit` — used only where the field is already provably
   * identical to what is on record (`cellUndo`/`cellRedo` just returned
   * false, which by construction means `field.value === cellHistory[0]`, the
   * value the cell opened with). `applyEdit` always re-serializes the WHOLE
   * table (see the module doc), which can rewrite column padding even when
   * no cell's content actually changed — dispatching that here, right before
   * handing off to the document's own undo, would create a fresh undo step
   * out of nothing and immediately eat it undoing THAT instead of the edit
   * the author actually meant to remove.
   */
  const closeWithoutWriting = () => {
    if (settled) return;
    close();
    host.focus();
  };

  /** Enter inside a cell: a break, continuing a list when the line is one. */
  const insertBreak = (continueList: boolean) => {
    const caret = field.selectionStart ?? field.value.length;
    const end = field.selectionEnd ?? caret;
    const line = lineAround(field.value, caret);
    const continuation = continueList ? listContinuation(line.text) : null;

    if (continuation === '') {
      // Enter on an empty list item ends the list instead of growing it.
      field.setRangeText('', line.from, line.to, 'end');
      autosize();
      return;
    }

    // A collapsed caret can legally sit right at a folded link's label edge
    // (`rawOffsetAtDom` puts it there for what looks like the visual end/start
    // of the line) — splitting exactly there would tear `[label](url)` in
    // half. The same goes for `**bold**`: a caret visually after the word sits
    // before the closing `**` in the source. `enterSplit` (gfm-table.ts) moves
    // the split past closing markers, or closes and reopens a span it is inside.
    let from = caret;
    let to = end;
    let before = '';
    let after = '';
    if (caret === end) {
      const parsed = parseCellLine(line.text);
      const local = caret - line.from - parsed.marker.length;
      const split = enterSplit(parsed.text, local);
      from = to = line.from + parsed.marker.length + split.at;
      before = split.close;
      after = split.open;
    }

    field.setRangeText(`${before}\n${continuation ?? ''}${after}`, from, to, 'end');
    autosize();
  };

  /**
   * Backspace/Delete right next to a folded link's hidden marker: deletes the
   * whole `[label](url)` instead of just the marker on that side, which would
   * otherwise leave `[label` or `label](url)` behind — the same trap as
   * Enter, one key press either direction. Returns false (does nothing) for
   * every other position, including mid-label, which native contenteditable
   * deletion keeps handling one character at a time.
   */
  const deleteNextToLink = (forward: boolean): boolean => {
    const caret = field.selectionStart ?? 0;
    const end = field.selectionEnd ?? caret;
    if (caret !== end) return false;
    const line = lineAround(field.value, caret);
    const parsed = parseCellLine(line.text);
    const local = caret - line.from - parsed.marker.length;
    const span = riskyLinkSpan(parsed.text, local, forward);
    if (!span) return false;
    const base = line.from + parsed.marker.length;
    field.setRangeText('', base + span.from, base + span.to, 'start');
    autosize();
    return true;
  };

  /**
   * The cell's mini-slash. It deliberately does NOT take focus: focusing it
   * would blur the textarea, which commits the cell and re-renders the grid out
   * from under the menu. The field's own keydown drives it instead.
   */
  const openSlash = (at: number) => {
    slash?.close();
    const rect = field.getBoundingClientRect();
    // Line-prefix items (bullet/task/ordered/heading): the whole line up to the
    // slash becomes the marker — the trigger only ever fires at the start of a
    // blank line (see the `input` listener below), so there is nothing else on
    // it to preserve.
    const pick = (marker: string) => {
      const line = lineAround(field.value, at);
      field.setRangeText(marker, line.from, at + 1, 'end');
      field.focus();
      autosize();
    };
    // Two items are CONTENT the cell holds and the grid draws: a link is valid
    // anywhere in a cell, and an image (`cellImage`) is too. The link replaces
    // just the trigger with a placeholder pair and selects the label — typing
    // overwrites it, same as a fresh cell opening under `focus: 'all'`. Every
    // other main-menu entry (table, callout, mermaid, divider, pagetree,
    // `<details>`…) is a BLOCK the grid has no shape for, so it is deliberately
    // left out rather than writing markdown a table cell cannot hold.
    const pickLink = () => {
      // The popover asks for an address or a page; Esc leaves the `/` as typed.
      const line = lineAround(field.value, at);
      const ctx = host.pageContext();
      openFieldLinkPopover(field, { from: line.from, to: at + 1 }, ctx, { label: '', onDone: autosize });
    };
    // The system file dialog takes the window's focus, so the field blurs; the
    // flag keeps that blur from committing the cell (the blur handler checks
    // it). It lifts on `change`, on `cancel`, or — for a browser that fires
    // neither — when the window gets its focus back.
    const pickImage = () => {
      let held = true;
      const release = () => {
        if (!held) return;
        held = false;
        window.removeEventListener('focus', release);
        releaseHold();
      };
      const releaseHold = holdCell(field);
      window.addEventListener('focus', release);
      host.chooseImages(
        (images) => {
          release();
          if (!field.isConnected) return;
          // The trigger gives way to the placeholders, like a pasted image.
          if (field.value[at] === '/') field.setRangeText('', at, at + 1, 'start');
          void pasteCellImages(host, field, images, autosize);
        },
        release,
      );
    };
    // The emoji grid takes the focus for its search box: the cell is held (cell-hold.ts) meanwhile.
    const pickEmoji = () => {
      // The `/` stays until the grid is answered: it is what says where the emoji goes, and is found
      // again if a collaborator's edit moved it meanwhile.
      const where = trackRange(field.value, { from: at, to: at + 1 });
      const slashAt = () => {
        const found = where(field.value);
        return found && field.value[found.from] === '/' ? found : null;
      };
      const release = holdCell(field);
      openEmojiPicker({
        x: rect.left,
        y: rect.bottom + 4,
        favourites: host.emojiFavourites(),
        onPick: (emoji) => {
          const found = slashAt();
          if (!found) return reportLostWrite(field, emoji);
          field.setRangeText(emoji, found.from, found.to, 'end');
          autosize();
        },
        onClose: (reason) => {
          // Not picked: the trigger goes, as it does for the lists.
          if (reason !== 'pick') {
            const found = slashAt();
            if (found) field.setRangeText('', found.from, found.to, 'start');
          }
          release(reason === 'outside' ? 'leave' : 'restore');
        },
      });
    };
    slash = openMenu({
      x: rect.left,
      y: rect.bottom + 4,
      flipY: rect.top - 4,
      ariaLabel: t('cellSlash.aria'),
      takeFocus: false,
      items: [
        { label: t('cellSlash.bullet'), icon: 'list', onSelect: () => pick(BULLET) },
        { label: t('cellSlash.task'), icon: 'checklist', onSelect: () => pick(TASK_OPEN) },
        { label: t('cellSlash.ordered'), icon: 'listOrdered', onSelect: () => pick('1. ') },
        { label: t('cellSlash.heading1'), icon: 'heading', onSelect: () => pick('# ') },
        { label: t('cellSlash.heading2'), icon: 'heading', onSelect: () => pick('## ') },
        { label: t('cellSlash.heading3'), icon: 'heading', onSelect: () => pick('### ') },
        { label: t('cellSlash.link'), icon: 'link', onSelect: pickLink },
        { label: t('cellSlash.image'), icon: 'image', onSelect: pickImage },
        { label: t('cellSlash.emoji'), icon: 'smile', onSelect: pickEmoji },
      ],
      onClose: () => {
        slash = null;
      }
    });
  };

  field.addEventListener('input', (event) => {
    autosize();
    // Native contenteditable typing never goes through `setRangeText` (that
    // wrapper only sees the field's own programmatic edits), so it needs its
    // own path into the undo history — debounced, so one burst of keystrokes
    // undoes as a single step instead of one per character.
    scheduleSnapshot();
    const data = (event as InputEvent).data;
    // Any other keystroke means the author moved on from the mini-slash.
    if (slash) slash.close();
    if (data !== '/') return;
    const caret = field.selectionStart ?? 0;
    const line = lineAround(field.value, caret);
    // Only at the start of a line — a slash inside a sentence is just a slash.
    // A list item counts as blank after its marker: the field shows `• `, `[ ] ` or `1. ` as plain text.
    if (field.value.slice(line.from, caret - 1).replace(LIST_MARKER_PREFIX, '').trim() !== '') return;
    openSlash(caret - 1);
  });

  // Commands from the pinned top toolbar while this cell has focus (lists,
  // inline code): they act on the cell's text, never on the document.
  field.addEventListener(CELL_COMMAND_EVENT, (event) => {
    const command = (event as CustomEvent<CellCommand>).detail;
    if (typeof command === 'object') {
      formatting.exec(command);
      return;
    }
    if (command === 'heading1' || command === 'heading2' || command === 'heading3' || command === 'quote') {
      const edit = cellBlockEdit(field.value, field.selectionStart ?? 0, field.selectionEnd ?? 0, command);
      field.value = edit.value;
      field.setSelectionRange(edit.from, edit.to);
      field.focus();
      autosize();
      formatting.refresh();
      return;
    }
    const from = field.selectionStart ?? 0;
    const to = field.selectionEnd ?? from;
    if (command === 'code') {
      // A fenced block cannot live in a pipe row: the button wraps inline code, line by line.
      const text = field.value;
      const segments: { from: number; to: number }[] = [];
      let at = 0;
      for (const line of text.split('\n')) {
        const lo = Math.max(from, at);
        const hi = Math.min(to, at + line.length);
        if (from === to ? from >= at && from <= at + line.length : lo < hi) segments.push({ from: lo, to: hi });
        at += line.length + 1;
      }
      let next = text;
      let start = from;
      let end = to;
      let total = 0;
      for (const seg of [...segments].reverse()) {
        const edit = inlineFormatEdit(next, seg.from, seg.to, 'code');
        const before = next.length;
        next = applyFormatEdit(next, edit);
        total += next.length - before;
        if (segments.length === 1) {
          start = edit.selection.from;
          end = edit.selection.to;
        }
      }
      if (segments.length > 1) end = to + total;
      field.value = next;
      field.setSelectionRange(start, Math.max(start, Math.min(end, next.length)));
    } else {
      const edit = cellListEdit(field.value, from, to, command);
      field.value = edit.value;
      field.setSelectionRange(edit.from, edit.to);
    }
    field.focus();
    autosize();
    formatting.refresh();
  });

  field.addEventListener('keydown', (event) => {
    // While an IME composition is open, Enter/Tab/Escape/the arrows belong to
    // the IME (they pick, confirm or cancel a candidate): `isComposing` for
    // most browsers, keyCode 229 for the one key Safari delivers after
    // `compositionend`. Reading them as cell navigation split the cell, moved
    // on to the next one or closed it from under the composition.
    if (event.isComposing || event.keyCode === 229) return;
    const { rows, cols } = gridSize(wrap);
    // The formatting hotkeys are handled by `attachFieldFormatting`; nothing
    // below may treat them as navigation.
    if (formatForEvent(event) || isLinkShortcut(event)) return;

    // Undo/redo. `preventDefault` + `stopPropagation` unconditionally, even
    // when there is nothing left in the cell's own history: the browser's
    // native contenteditable undo must never fire here (it mangles the
    // `cm-md-cell-line` structure `editableCellText` depends on), and the
    // key never reaches CodeMirror's own keymap on its own — the field sits
    // outside `view.contentDOM`, so this handler is the only thing standing
    // between the keypress and either outcome.
    const mod = (event.metaKey || event.ctrlKey) && !event.altKey;
    // Written live, the cell has no history of its own: the document's undo
    // steps through what was typed (Yjs groups it by pause, 400 ms) and the
    // field follows the document (`remote`).
    if (live && mod && ((event.key === 'z' || event.key === 'Z' || (!event.shiftKey && (event.key === 'y' || event.key === 'Y'))))) {
      event.preventDefault();
      event.stopPropagation();
      const release = host.holdViewport();
      try {
        if (event.shiftKey || event.key === 'y' || event.key === 'Y') host.redo();
        else host.undo();
        // Undoing the paste also removes the new cell editor.
        if (!field.isConnected && document.activeElement === document.body) host.focus();
      } finally {
        release();
      }
      return;
    }
    if (mod && (event.key === 'z' || event.key === 'Z')) {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) {
        if (!cellRedo()) {
          closeWithoutWriting();
          host.redo();
        }
      } else if (!cellUndo()) {
        closeWithoutWriting();
        host.undo();
      }
      return;
    }
    if (mod && !event.shiftKey && (event.key === 'y' || event.key === 'Y')) {
      event.preventDefault();
      event.stopPropagation();
      if (!cellRedo()) {
        closeWithoutWriting();
        host.redo();
      }
      return;
    }

    // While the mini-slash is up it owns the navigation keys.
    if (slash) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        slash.move(event.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        slash.choose();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        slash.close();
        return;
      }
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      // Written live, the text is in the document already: the cell closes and
      // keeps it, and the columns are aligned if typing left them out.
      const pending = live && (cellTextToRaw(field.value) !== cellSession.original || cellSession.dirty);
      const value = cellTextToRaw(field.value);
      close();
      if (pending) applyEdit(host, wrap, (table) => setCell(table, ref.row, ref.col, value), { joinUndo: cellSession.dirty });
      writeRange(host, wrap, null);
      paintSelection(wrap);
      host.focus();
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      if (event.metaKey || event.ctrlKey) commit(verticalMove(ref, rows, 1));
      else insertBreak(!event.shiftKey);
      return;
    }

    if (event.key === 'Backspace' || event.key === 'Delete') {
      // Only claims the key at the four risky edges right next to a folded
      // link marker; everywhere else it declines and native contenteditable
      // deletion runs exactly as it always has.
      if (deleteNextToLink(event.key === 'Delete')) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }

    if (event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      /*
       * Tab has two jobs in a table and only one key, so the caret decides
       * which: ON A LIST ITEM it changes that item's level (Shift+Tab back
       * out), ANYWHERE ELSE it keeps the meaning it has had since round 21 and
       * walks to the next cell — off the last one, that still appends a row.
       *
       * The line under the caret is the whole test, and `shiftCellIndent`
       * answers it in one place: null means "not an item", which is the signal
       * to fall through to navigation. So the gesture is only ever borrowed
       * where a list is what the author is looking at (round 28 — the reference
       * case is a Confluence "card" cell, a two-level list), and a cell of
       * ordinary text never loses its Tab.
       */
      const caret = field.selectionStart ?? 0;
      const line = lineAround(field.value, caret);
      const nested = shiftCellIndent(line.text, event.shiftKey ? -1 : 1);
      if (nested !== null) {
        if (nested !== line.text) {
          const shift = nested.length - line.text.length;
          field.setRangeText(nested, line.from, line.to, 'preserve');
          const at = Math.max(line.from, caret + shift);
          field.setSelectionRange(at, at);
          autosize();
        }
        return;
      }
      commit(horizontalMove(ref, cols, rows, event.shiftKey ? -1 : 1));
      return;
    }

    // Arrows leave the cell only from its first/last line, so a multi-line cell
    // still navigates its own text first.
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      const caret = field.selectionStart ?? 0;
      if (caret !== (field.selectionEnd ?? caret)) return;
      const up = event.key === 'ArrowUp';
      const line = lineAround(field.value, caret);
      if (up ? line.from !== 0 : line.to !== field.value.length) return;
      const move = verticalMove(ref, rows, up ? -1 : 1);
      // Never grow the table by walking off its bottom edge — that is Tab's job.
      if (move.kind === 'newRow') return;
      event.preventDefault();
      event.stopPropagation();
      commit(move);
    }
  });

  field.addEventListener('paste', (event) => {
    // An image file (a screenshot, a copied picture) is uploaded like one pasted
    // into the page (uploads.ts): a placeholder now, its markdown once the
    // server has it — in the field while it is open, in the document after.
    const images = Array.from(event.clipboardData?.files ?? []).filter(isImageFile);
    if (images.length > 0) {
      event.preventDefault();
      const caption = imageCaption(event.clipboardData?.getData('text/plain') ?? '');
      if (caption) field.setRangeText(sanitizeCellPaste(caption) + '\n', field.selectionStart, field.selectionEnd, 'end');
      void pasteCellImages(host, field, images, autosize);
      return;
    }
    if (!event.clipboardData) return;
    event.preventDefault();
    const text = clipboardText(event.clipboardData);
    if (!text) return;
    const start = field.selectionStart ?? field.value.length;
    const end = field.selectionEnd ?? start;
    // A lone URL pasted over selected words links them instead of replacing
    // them (format.ts decides; it is the same rule the document uses).
    const url = start === end ? null : pastedUrl(text);
    const link = url ? linkOverSelectionEdit(field.value, start, end, url) : null;
    if (link) {
      const [change] = link.changes;
      field.setRangeText(change.insert, change.from, change.to, 'end');
      autosize();
      return;
    }
    // The app's own page URL ("Copy link" in the sidebar) at a bare caret
    // becomes a link titled with the page (paste-page-link.ts) — the cell holds
    // the raw markdown, `|` is escaped later when the row is written.
    const pageUrl = start === end ? pastedUrl(text) : null;
    const pageRef = pageUrl ? pageRefOf(pageUrl) : null;
    if (pageUrl && pageRef) {
      const ctx = host.pageContext();
      const known = knownPageLink(pageRef, pageUrl, ctx, false);
      if (known) {
        field.setRangeText(known, start, end, 'end');
        autosize();
        return;
      }
      // Never held: the bare URL goes in now; the title upgrades it later if
      // the cell still shows the URL (near where it went in) and is still open.
      field.setRangeText(pageUrl, start, end, 'end');
      autosize();
      void resolvePageLink(pageUrl, ctx, false).then((markdown) => {
        if (!markdown || !field.isConnected) return;
        const value = field.value;
        const at = value.startsWith(pageUrl, start) ? start : value.indexOf(pageUrl, Math.max(0, start - 32));
        if (at < 0) return;
        const caret = field.selectionStart ?? value.length;
        const atEnd = caret === at + pageUrl.length;
        field.setRangeText(markdown, at, at + pageUrl.length, atEnd ? 'end' : 'preserve');
        autosize();
      });
      return;
    }
    field.setRangeText(sanitizeCellPaste(text), start, end, 'end');
    autosize();
  });

  // Only a real focus change commits from here. A blur that a teardown caused
  // has already been served by `rescueCellDraft`, which settled the editor, so
  // `commit` returns at its own guard — the `isConnected` test below is just
  // the cheap half of that and never was enough on its own: Blink drops focus
  // from `WillRemoveChild`, while the node is still in the document.
  // The number of an ordered line opens "Start at" for its run.
  // A popover whose target changed under it dropped its write: the text is offered back, like a draft.
  field.addEventListener(CELL_WRITE_LOST, (event) => {
    const text = (event as CustomEvent<string>).detail;
    host.toast(t('table.writeLost'), {
      label: t('table.copyDraft'),
      run: () => void navigator.clipboard?.writeText(text).catch(() => undefined),
    });
  });

  // A click on a picture asks for its panel; unanswered, the cell shows the Markdown instead.
  field.addEventListener(CELL_IMAGE_EVENT, (event) => {
    if (openCellImagePanel(field, (event as CustomEvent<CellImageDetail>).detail)) event.preventDefault();
  });

  field.addEventListener('click', (event) => {
    // A status badge opens its popover (text and colour), like in the page text.
    const badge = event.target instanceof Element ? event.target.closest<HTMLElement>('.folio-status') : null;
    if (badge && field.contains(badge) && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      openCellStatusPopover(field, badge);
      return;
    }
    const index = orderedMarkerLine(event);
    if (index === null) return;
    const item = (event.target as HTMLElement).getBoundingClientRect();
    openCellStartPopover(field, index, { x: item.left, y: item.bottom + 4 });
  });

  field.addEventListener('blur', () => {
    // A popover opened from the cell has the focus for a moment; committing now would rebuild
    // the cell under it (`openFieldLinkPopover` re-sends the blur if needed).
    if (cellHeld(field)) return;
    if (field.isConnected) commit(null);
  });
}

/**
 * Re-open the cell a commit was heading for, or the first header cell of a
 * table that was just inserted. Runs synchronously when the element is already
 * in the document (the `updateDOM` path) so rapid Tab never drops a keystroke.
 */
/** The cell a commit is heading for, stamped on the wrapper by `commit`/a click — with the caret it should open at. */
function readPendingFocus(wrap: HTMLElement): { ref: CellRef; mode: FocusMode } | null {
  const { focusRow, focusCol, focusMode } = wrap.dataset;
  if (focusRow === undefined || focusCol === undefined) return null;
  const mode: FocusMode = focusMode !== undefined && focusMode !== 'all' ? Number(focusMode) : 'all';
  return { ref: { row: Number(focusRow), col: Number(focusCol) }, mode: Number.isFinite(mode) || mode === 'all' ? mode : 'all' };
}

function clearPendingFocus(wrap: HTMLElement): void {
  delete wrap.dataset.focusRow;
  delete wrap.dataset.focusCol;
  delete wrap.dataset.focusMode;
}

function applyPendingFocus(host: TableHost, wrap: HTMLElement): void {
  const pending = readPendingFocus(wrap);
  if (pending) {
    clearPendingFocus(wrap);
    openWhenReady(host, wrap, pending.ref, pending.mode);
    return;
  }

  if (!pendingInsert) return;
  if (Date.now() - pendingInsert.at > INSERT_FOCUS_WINDOW_MS) {
    pendingInsert = null;
    return;
  }
  const wanted = pendingInsert.from;
  // toDOM runs before the element is in the document, so the position check has
  // to wait until it is.
  requestAnimationFrame(() => {
    if (!pendingInsert || !wrap.isConnected) return;
    let at: number;
    try {
      at = host.positionOf(wrap);
    } catch {
      return;
    }
    if (at !== wanted) return;
    const focus = pendingInsert.focus;
    pendingInsert = null;
    const cell = findCell(wrap, focus);
    if (cell) beginEdit(host, wrap, cell, 'all');
  });
}

function openWhenReady(host: TableHost, wrap: HTMLElement, ref: CellRef, focus: FocusMode): void {
  const open = () => {
    const cell = findCell(wrap, ref);
    if (cell) beginEdit(host, wrap, cell, focus);
  };
  if (wrap.isConnected) open();
  else requestAnimationFrame(open);
}
