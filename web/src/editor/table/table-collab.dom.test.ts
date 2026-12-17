// @vitest-environment jsdom
/**
 * Two peers, one table (editor-cleanup plan, stage 4, step 1).
 *
 * Two REAL `EditorView`s, each over its own `Y.Doc`, joined by an update relay: whatever one peer's Y.Doc emits, the other applies under a
 * foreign origin, exactly the shape a websocket provider produces. View A is
 * the author with a cell open; view B is the other person typing in the same
 * table.
 *
 * The scenarios of a collaborator's edit landing while a cell is open pin
 * stage 4, step 9: the cell stays open, is followed to wherever its row and
 * column went, and its draft only ever lands in that cell. (Before step 9 the
 * cell closed at once and the draft went to the address it had opened with,
 * which after a row or column was inserted or deleted ahead of it was another
 * cell.) See `table-golden.test.ts` for the byte-level corpus.
 */
import { Compartment, EditorSelection, EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorView, keymap } from '@codemirror/view';
import { undo, undoKeymap, redo } from '../collab/undo';
import { folioCollab } from '../collab-sync';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HEADER_ROW,
  deleteColumn,
  deleteRow,
  insertColumn,
  insertRow,
  mergeRange,
  moveColumn,
  moveRow,
  parseGfmTable,
  serializeGfmTable,
  setCell,
  type GfmTable,
} from './model/gfm-table';
import { lineChanges } from './model/line-changes';
import { quoteLines, tableRangeAt, unquoteLines } from '../live-decorations';
import { t } from '../i18n';
import { livePreview, livePreviewConfig } from '../live-preview';
import { markdownEditorExtensions } from '../markdown-setup';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const CONTEXT = { space: 'eng', pagePath: 'a.md', pageId: 'P1' };
const pad = (rows: string[]) => serializeGfmTable(parseGfmTable(rows.join('\n'))!);

/** Three columns, three body rows, every cell distinct so a misplaced write is visible. */
const TABLE = pad([
  '| h0 | h1 | h2 |',
  '| --- | --- | --- |',
  '| a0 | a1 | a2 |',
  '| b0 | b1 | b2 |',
  '| c0 | c1 | c2 |',
]);
const DOC = ['# page', '', TABLE, '', 'tail', ''].join('\n');

/* ---------------------------------------------------------------- harness -- */

interface Peer {
  name: string;
  view: EditorView;
  ytext: Y.Text;
  ydoc: Y.Doc;
  host: HTMLElement;
  text(): string;
  cell(row: number, col: number): HTMLTableCellElement | null;
  field(): HTMLTextAreaElement | null;
  /** Where the open cell editor is, as `row,col` (header is -1), or null. */
  open(): string | null;
  /** The table's rows as written in this peer's document. */
  rows(): { header: string[]; body: string[][] } | null;
}

const views: EditorView[] = [];
const docs: Y.Doc[] = [];

function peer(name: string, ydoc: Y.Doc, initial: string): Peer {
  docs.push(ydoc);
  const ytext = ydoc.getText('content');
  const awareness = new Awareness(ydoc);
  const undoManager = new Y.UndoManager(ytext, { captureTimeout: 0 });
  const host = document.createElement('div');
  host.dataset.peer = name;
  document.body.appendChild(host);
  const mode = new Compartment();
  const view = new EditorView({
    state: EditorState.create({
      doc: initial,
      extensions: [
        markdownEditorExtensions(),
        livePreview,
        mode.of(livePreviewConfig(true, CONTEXT)),
        keymap.of(undoKeymap),
        folioCollab(ytext, awareness, { undoManager }),
      ],
      selection: EditorSelection.single(0),
    }),
    parent: host,
  });
  views.push(view);
  const self: Peer = {
    name,
    view,
    ytext,
    ydoc,
    host,
    text: () => view.state.doc.toString(),
    cell: (row, col) => host.querySelector<HTMLTableCellElement>(`[data-row="${row}"][data-col="${col}"]`),
    field: () => host.querySelector<HTMLTextAreaElement>('.cm-md-cellinput'),
    open: () => {
      const cell = self.field()?.closest<HTMLElement>('td,th');
      return cell ? `${cell.dataset.row},${cell.dataset.col}` : null;
    },
    rows: () => {
      const table = tableIn(view);
      return table ? { header: table.header, body: table.rows } : null;
    },
  };
  return self;
}

/** Two peers over one document, linked by a synchronous relay. */
function pair(initial = DOC): { a: Peer; b: Peer } {
  const docA = new Y.Doc();
  docA.getText('content').insert(0, initial);
  const docB = new Y.Doc();
  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
  docA.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'relay') queueMicrotask(() => Y.applyUpdate(docB, update, 'relay'));
  });
  docB.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'relay') queueMicrotask(() => Y.applyUpdate(docA, update, 'relay'));
  });
  return { a: peer('A', docA, initial), b: peer('B', docB, initial) };
}

// Pins the OLD write model (editor cleanup, stage 4, step 11 turned `tableLiveWrite` on by default): this file tests the draft, which stays in code until step 12.
beforeEach(() => localStorage.setItem('folio:flag:tableLiveWrite', '0'));

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  for (const doc of docs.splice(0)) doc.destroy();
  document.body.replaceChildren();
});

function tableRange(view: EditorView) {
  const tree = ensureSyntaxTree(view.state, view.state.doc.length, 5000)!;
  const at = view.state.doc.toString().indexOf('\n| ') + 1;
  return tableRangeAt(view.state.doc, tree, at);
}

function tableIn(view: EditorView): GfmTable | null {
  const range = tableRange(view);
  if (!range) return null;
  const written = view.state.doc.sliceString(range.from, range.to);
  return parseGfmTable(range.prefix ? unquoteLines(written) : written);
}

/**
 * What B's own widget would write for `mutate`: `applyEdit`'s body, on B's
 * state. B's grid itself is not driven here — the point is the bytes that
 * reach A — but `a cell committed in view A ...` below ties the same recipe to
 * a real widget commit. It writes line by line (`lineChanges`), as `applyEdit` does.
 */
function edit(p: Peer, mutate: (table: GfmTable) => GfmTable): void {
  const range = tableRange(p.view)!;
  const written = p.view.state.doc.sliceString(range.from, range.to);
  const next = serializeGfmTable(mutate(parseGfmTable(range.prefix ? unquoteLines(written) : written)!));
  const changes = lineChanges(written, quoteLines(next, range.prefix)).map((c) => ({
    from: range.from + c.from,
    to: range.from + c.to,
    insert: c.insert,
  }));
  p.view.dispatch({ changes });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** Open a cell the way a click does. */
function openCell(p: Peer, row: number, col: number): HTMLTextAreaElement {
  p.cell(row, col)!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  return p.field()!;
}

/** Replace the field's value and fire the `input` event the real DOM would. */
function type(field: HTMLTextAreaElement, value: string): void {
  field.value = value;
  field.dispatchEvent(new InputEvent('input', { bubbles: true, data: value.slice(-1) }));
}

function key(target: EventTarget, init: KeyboardEventInit & { key: string }): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

const undoKey = (target: EventTarget, extra: KeyboardEventInit = {}) =>
  key(target, { key: 'z', code: 'KeyZ', metaKey: true, ...extra });
const redoKey = (target: EventTarget) => undoKey(target, { shiftKey: true });

/** Anything an event listener throws; jsdom reports it here instead of rethrowing. */
function collectErrors(): { seen: () => string[]; stop: () => void } {
  const errors: string[] = [];
  const onError = (event: ErrorEvent) => errors.push(String(event.error?.message ?? event.message));
  window.addEventListener('error', onError);
  return { seen: () => errors, stop: () => window.removeEventListener('error', onError) };
}

/** The toast over a peer's editor: its message and the button it offers, if any. */
function toastOf(p: Peer): { message: string; button: HTMLButtonElement | null } | null {
  const toast = p.host.querySelector('.folio-editor__toast');
  if (!toast) return null;
  const button = toast.querySelector<HTMLButtonElement>('button');
  return { message: (toast.textContent ?? '').replace(button?.textContent ?? '', '').trim(), button };
}

const BODY = (b: Peer['rows'] extends () => infer R ? R : never) => b?.body;

/* ------------------------------------------------------------- the harness -- */

describe('the two-peer harness itself', () => {
  it('starts with the same bytes on both sides and draws a grid on both', () => {
    const { a, b } = pair();
    expect(a.text()).toBe(DOC);
    expect(b.text()).toBe(DOC);
    expect(a.cell(1, 1)?.dataset.raw).toBe('b1');
    expect(b.cell(1, 1)?.dataset.raw).toBe('b1');
  });

  it('relays a change both ways and ends up identical', async () => {
    const { a, b } = pair();
    edit(b, (t) => setCell(t, 0, 0, 'from-b'));
    await settle();
    expect(a.text()).toBe(b.text());
    expect(a.rows()!.body[0][0]).toBe('from-b');
    edit(a, (t) => setCell(t, 2, 2, 'from-a'));
    await settle();
    expect(b.text()).toBe(a.text());
    expect(b.rows()!.body[2][2]).toBe('from-a');
  });

  it('a cell committed in view A writes the same bytes as the recipe used for B', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'by-widget');
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    const viaWidget = a.text();

    const { a: a2 } = pair();
    edit(a2, (t) => setCell(t, 1, 1, 'by-widget'));
    expect(viaWidget).toBe(a2.text());
    expect(b.text()).toBe(viaWidget);
  });
});

/* ------------------------------------------------ B edits while A has a cell open -- */

type Body = string[][];
const GRID: Body = [
  ['a0', 'a1', 'a2'],
  ['b0', 'b1', 'b2'],
  ['c0', 'c1', 'c2'],
];
const withCell = (body: Body, row: number, col: number, value: string): Body =>
  body.map((r, i) => r.map((v, j) => (i === row && j === col ? value : v)));

interface Scenario {
  name: string;
  /** What the other person does to the table. */
  remote: (table: GfmTable) => GfmTable;
  header: string[];
  /**
   * The body both documents end up with once B's edit is in and A has left the cell
   * (the draft `DRAFT` was typed into body cell 1,1 = `b1`).
   */
  body: Body;
  /** Where A's cell is open after B's edit, as `row,col`; null when B's edit removed its row or column. */
  open: string | null;
}

const H3 = ['h0', 'h1', 'h2'];
const BLANK3 = ['', '', ''];

const SCENARIOS: Scenario[] = [
  // (a) the same cell
  {
    name: '(a) same cell edited by B: the cell stays open with the draft, and the commit overwrites B\'s text',
    remote: (t) => setCell(t, 1, 1, 'REMOTE'),
    header: H3,
    body: withCell(GRID, 1, 1, 'DRAFT'),
    open: '1,1',
  },
  // (b) another cell
  {
    name: '(b) another cell edited by B: the cell stays open, both edits survive',
    remote: (t) => setCell(t, 0, 0, 'REMOTE'),
    header: H3,
    body: withCell(withCell(GRID, 0, 0, 'REMOTE'), 1, 1, 'DRAFT'),
    open: '1,1',
  },
  {
    name: '(b) header cell edited by B: the cell stays open, both edits survive',
    remote: (t) => setCell(t, HEADER_ROW, 1, 'REMOTE'),
    header: ['h0', 'REMOTE', 'h2'],
    body: withCell(GRID, 1, 1, 'DRAFT'),
    open: '1,1',
  },
  {
    name: '(b) cell of the same row edited by B: the cell stays open, both edits survive',
    remote: (t) => setCell(t, 1, 2, 'REMOTE'),
    header: H3,
    body: withCell(withCell(GRID, 1, 2, 'REMOTE'), 1, 1, 'DRAFT'),
    open: '1,1',
  },
  // (c) a row inserted
  {
    name: '(c) row inserted above the whole table body: the cell moves down with its row, the draft lands in b1',
    remote: (t) => insertRow(t, -1),
    header: H3,
    body: [BLANK3, ['a0', 'a1', 'a2'], ['b0', 'DRAFT', 'b2'], ['c0', 'c1', 'c2']],
    open: '2,1',
  },
  {
    name: '(c) row inserted directly above the open cell: the cell moves down with its row, the draft lands in b1',
    remote: (t) => insertRow(t, 0),
    header: H3,
    body: [['a0', 'a1', 'a2'], BLANK3, ['b0', 'DRAFT', 'b2'], ['c0', 'c1', 'c2']],
    open: '2,1',
  },
  {
    name: '(c) row inserted below the open cell: the cell stays, the draft lands in b1',
    remote: (t) => insertRow(t, 1),
    header: H3,
    body: [['a0', 'a1', 'a2'], ['b0', 'DRAFT', 'b2'], BLANK3, ['c0', 'c1', 'c2']],
    open: '1,1',
  },
  // (d) a column inserted
  {
    name: '(d) column inserted left of the whole table: the cell moves right with its column, the draft lands in b1',
    remote: (t) => insertColumn(t, -1),
    header: ['', 'h0', 'h1', 'h2'],
    body: [['', 'a0', 'a1', 'a2'], ['', 'b0', 'DRAFT', 'b2'], ['', 'c0', 'c1', 'c2']],
    open: '1,2',
  },
  {
    name: '(d) column inserted directly left of the open cell: the cell moves right with its column, the draft lands in b1',
    remote: (t) => insertColumn(t, 0),
    header: ['h0', '', 'h1', 'h2'],
    body: [['a0', '', 'a1', 'a2'], ['b0', '', 'DRAFT', 'b2'], ['c0', '', 'c1', 'c2']],
    open: '1,2',
  },
  {
    name: '(d) column inserted right of the open cell: the cell stays, the draft lands in b1',
    remote: (t) => insertColumn(t, 1),
    header: ['h0', 'h1', '', 'h2'],
    body: [['a0', 'a1', '', 'a2'], ['b0', 'DRAFT', '', 'b2'], ['c0', 'c1', '', 'c2']],
    open: '1,1',
  },
  // (e) a row or column deleted
  {
    name: '(e) row of the open cell deleted by B: the cell closes, nothing is written (c1 keeps its text)',
    remote: (t) => deleteRow(t, 1),
    header: H3,
    body: [['a0', 'a1', 'a2'], ['c0', 'c1', 'c2']],
    open: null,
  },
  {
    name: '(e) a row above the open cell deleted by B: the cell moves up with its row, the draft lands in b1',
    remote: (t) => deleteRow(t, 0),
    header: H3,
    body: [['b0', 'DRAFT', 'b2'], ['c0', 'c1', 'c2']],
    open: '0,1',
  },
  {
    name: '(e) a row below the open cell deleted by B: the cell stays, the draft lands in b1',
    remote: (t) => deleteRow(t, 2),
    header: H3,
    body: [['a0', 'a1', 'a2'], ['b0', 'DRAFT', 'b2']],
    open: '1,1',
  },
  {
    name: '(e) column of the open cell deleted by B: the cell closes, nothing is written (b2 keeps its text)',
    remote: (t) => deleteColumn(t, 1),
    header: ['h0', 'h2'],
    body: [['a0', 'a2'], ['b0', 'b2'], ['c0', 'c2']],
    open: null,
  },
  {
    name: '(e) a column left of the open cell deleted by B: the cell moves left with its column, the draft lands in b1',
    remote: (t) => deleteColumn(t, 0),
    header: ['h1', 'h2'],
    body: [['a1', 'a2'], ['DRAFT', 'b2'], ['c1', 'c2']],
    open: '1,0',
  },
];

describe('B edits the table while A has a cell open and a draft typed in it', () => {
  for (const s of SCENARIOS) {
    it(s.name, async () => {
      const { a, b } = pair();
      const errors = collectErrors();
      const field = openCell(a, 1, 1);
      expect(a.open()).toBe('1,1');
      type(field, 'DRAFT');

      edit(b, s.remote);
      await settle();

      // B's edit is in, A has written nothing of its own yet.
      expect(a.text()).toBe(b.text());
      expect(a.open()).toBe(s.open);
      if (s.open) {
        // The very same field, still focused, still holding the draft.
        expect(a.field()).toBe(field);
        expect(document.activeElement).toBe(field);
        expect(field.value).toBe('DRAFT');
        expect(a.host.querySelectorAll('.cm-md-cellinput')).toHaveLength(1);
        expect(a.host.querySelector('.folio-editor__toast')).toBeNull();
      } else {
        expect(a.field()).toBeNull();
        expect(toastOf(a)?.message).toBe(t('table.openCellRemoved'));
      }
      const beforeCommit = a.text();

      // Leaving the cell writes the draft into the cell it is in now.
      field.dispatchEvent(new FocusEvent('blur'));
      await settle();
      errors.stop();
      expect(a.open()).toBeNull();
      expect(a.rows()).toEqual({ header: s.header, body: s.body });
      expect(b.text()).toBe(a.text());
      expect(b.rows()).toEqual({ header: s.header, body: s.body });
      expect(errors.seen()).toEqual([]);

      if (s.open) {
        // The commit is one undo step of A's own: undoing it brings back exactly B's table.
        runUndo(a.view);
        await settle();
        expect(a.text()).toBe(beforeCommit);
        expect(b.text()).toBe(a.text());
      } else {
        expect(a.text()).toBe(beforeCommit);
        expect(a.text()).not.toContain('DRAFT');
      }
    });
  }

  it('B edits a neighbour cell: A\'s cell stays open with its draft, caret and selection, and the grid shows B\'s text', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'DRAFT');
    field.setSelectionRange(1, 3);
    const cellNode = a.cell(1, 1);

    edit(b, (t) => setCell(t, 0, 0, 'REMOTE'));
    await settle();

    expect(a.field()).toBe(field);
    expect(a.cell(1, 1)).toBe(cellNode);
    expect(document.activeElement).toBe(field);
    expect(field.value).toBe('DRAFT');
    expect([field.selectionStart, field.selectionEnd]).toEqual([1, 3]);
    expect(a.cell(0, 0)!.textContent).toContain('REMOTE');
    expect(a.text()).toBe(b.text());
  });

  it('typing goes on after B\'s edit and Tab continues from the cell\'s new address', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'one');
    edit(b, (t) => insertRow(t, -1));
    await settle();
    expect(a.open()).toBe('2,1');
    type(a.field()!, 'one two');
    tabKey(a.field()!);
    await settle();
    // b1 got the text and the cell to its right (b2, now row 2) is the one open.
    expect(a.rows()!.body).toEqual([BLANK3, ['a0', 'a1', 'a2'], ['b0', 'one two', 'b2'], ['c0', 'c1', 'c2']]);
    expect(a.open()).toBe('2,2');
    expect(b.text()).toBe(a.text());
  });

  it('Escape after B moved the cell throws the draft away and writes nothing', async () => {
    const { a, b } = pair();
    type(openCell(a, 1, 1), 'DRAFT');
    edit(b, (t) => insertColumn(t, -1));
    await settle();
    const text = a.text();
    key(a.field()!, { key: 'Escape' });
    await settle();
    expect(a.open()).toBeNull();
    expect(a.text()).toBe(text);
    expect(b.text()).toBe(text);
  });

  it('a row of the open cell deleted by B: A is told, and the draft is not written anywhere', async () => {
    const { a, b } = pair();
    type(openCell(a, 1, 1), 'DRAFT');
    edit(b, (t) => deleteRow(t, 1));
    await settle();
    expect(a.open()).toBeNull();
    expect(toastOf(a)?.message).toBe(t('table.openCellRemoved'));
    expect(a.text()).not.toContain('DRAFT');
    expect(a.text()).toBe(b.text());
  });

  it('a column of the open cell deleted by B while A is typing in the header: nothing is written', async () => {
    const { a, b } = pair();
    type(openCell(a, HEADER_ROW, 2), 'DRAFT');
    edit(b, (t) => deleteColumn(t, 2));
    await settle();
    expect(a.open()).toBeNull();
    expect(a.rows()).toEqual({ header: ['h0', 'h1'], body: GRID.map((r) => r.slice(0, 2)) });
    expect(a.text()).toBe(b.text());
  });

  it('the cell\'s own text changed by B while A has not typed: the cell closes and shows B\'s text', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'b1');
    edit(b, (t) => setCell(t, 1, 1, 'REMOTE'));
    await settle();
    expect(a.open()).toBeNull();
    expect(a.cell(1, 1)!.textContent).toContain('REMOTE');
    expect(a.text()).toBe(b.text());
  });

  it('the cell\'s own text changed by B while A is typing: A\'s draft is kept and wins on commit, and undo gives B\'s text back', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'DRAFT');
    edit(b, (t) => setCell(t, 1, 1, 'REMOTE'));
    await settle();
    expect(a.field()).toBe(field);
    expect(field.value).toBe('DRAFT');
    expect(a.rows()!.body).toEqual(withCell(GRID, 1, 1, 'REMOTE'));
    const before = a.text();
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.rows()!.body).toEqual(withCell(GRID, 1, 1, 'DRAFT'));
    runUndo(a.view);
    await settle();
    expect(a.text()).toBe(before);
    expect(b.text()).toBe(a.text());
  });

  it('an untouched open cell just closes: nothing is written back, A keeps B\'s text', async () => {
    const { a, b } = pair();
    openCell(a, 1, 1);
    edit(b, (t) => setCell(t, 1, 1, 'REMOTE'));
    await settle();
    expect(a.open()).toBeNull();
    expect(a.rows()!.body).toEqual(withCell(GRID, 1, 1, 'REMOTE'));
    expect(b.text()).toBe(a.text());
  });

  it('an untouched open cell stays open when B edits a neighbour, and leaving it writes nothing', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    edit(b, (t) => setCell(t, 0, 0, 'REMOTE'));
    await settle();
    expect(a.field()).toBe(field);
    const text = a.text();
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.open()).toBeNull();
    expect(a.text()).toBe(text);
  });

  it('a draft equal to what the cell held is not written (no stray undo step), also after the cell moved', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'b1');
    edit(b, (t) => insertRow(t, -1));
    await settle();
    expect(a.open()).toBe('2,1');
    const text = a.text();
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.open()).toBeNull();
    expect(a.text()).toBe(text);
    expect(b.text()).toBe(a.text());
  });

  it('B typing outside the table (above and below it) leaves A\'s cell open and its commit lands in the right cell', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'DRAFT');
    b.view.dispatch({ changes: { from: 0, insert: 'REMOTE ' } });
    b.view.dispatch({ changes: { from: b.view.state.doc.length, insert: 'more' } });
    await settle();

    expect(a.open()).toBe('1,1');
    expect(a.field()!.value).toBe('DRAFT');
    expect(a.text().startsWith('REMOTE # page')).toBe(true);
    a.field()!.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.open()).toBeNull();
    expect(a.rows()!.body).toEqual(withCell(GRID, 1, 1, 'DRAFT'));
    expect(a.text()).toBe(b.text());
    expect(a.text().endsWith('tail\nmore')).toBe(true);
  });

  it('A commits first, then B edits the same table: the later bytes win and both converge', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'DRAFT');
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    edit(b, (t) => setCell(t, 1, 2, 'REMOTE'));
    await settle();
    expect(a.rows()!.body).toEqual(withCell(withCell(GRID, 1, 1, 'DRAFT'), 1, 2, 'REMOTE'));
    expect(a.text()).toBe(b.text());
  });
});

/* ------------------------------------- cells that cannot be followed safely -- */

const tableOfRows = (rows: string[]) => pad(rows);
const docOf = (...tables: string[]) => ['# page', '', ...tables.flatMap((x) => [x, '']), 'tail', ''].join('\n');
const HEAD3 = ['| h0 | h1 | h2 |', '| --- | --- | --- |'];
const copied: string[] = [];

describe('a cell that is moved, or cannot be told from a twin, while it is open', () => {
  it('B changes a cell of the open row and deletes another row in one write: the cell stays open in its row', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'DRAFT');
    edit(b, (t) => deleteRow(setCell(t, 1, 2, 'REMOTE'), 2));
    await settle();
    expect(a.field()).toBe(field);
    expect(a.open()).toBe('1,1');
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.rows()!.body).toEqual([['a0', 'a1', 'a2'], ['b0', 'DRAFT', 'REMOTE']]);
    expect(a.text()).toBe(b.text());
  });

  it('an agent-style rewrite (a column changes in every row, a row is appended): the cell stays open in its row', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'DRAFT');
    edit(b, (t) => {
      let n = t;
      for (let r = 0; r < 3; r++) n = setCell(n, r, 2, `done-${r}`);
      return setCell(insertRow(n, 2), 3, 0, 'new');
    });
    await settle();
    expect(a.field()).toBe(field);
    expect(a.open()).toBe('1,1');
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.rows()!.body).toEqual([['a0', 'a1', 'done-0'], ['b0', 'DRAFT', 'done-1'], ['c0', 'c1', 'done-2'], ['new', '', '']]);
  });

  it('B moves the open cell\'s row to the end: the cell follows it', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'DRAFT');
    edit(b, (t) => moveRow(t, 1, 2));
    await settle();
    expect(a.field()).toBe(field);
    expect(a.open()).toBe('2,1');
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.rows()!.body).toEqual([['a0', 'a1', 'a2'], ['c0', 'c1', 'c2'], ['b0', 'DRAFT', 'b2']]);
    expect(a.text()).toBe(b.text());
  });

  it('two tables of one shape, B deletes the one A is typing in: nothing is written into the other table', async () => {
    const t1 = tableOfRows(['| x | y |', '| --- | --- |', '| x0 | y0 |', '| x1 | y1 |']);
    const t2 = tableOfRows(['| p | q |', '| --- | --- |', '| p0 | q0 |', '| p1 | q1 |']);
    const { a, b } = pair(docOf(t1, t2));
    const field = openCell(a, 1, 1);
    type(field, 'DRAFT');
    const doc = b.text();
    b.view.dispatch({ changes: { from: doc.indexOf(t1), to: doc.indexOf(t2), insert: '' } });
    await settle();
    expect(a.open()).toBeNull();
    expect(toastOf(a)?.message).toBe(t('table.openCellRemoved'));
    await settle();
    expect(a.text()).toBe(b.text());
    expect(a.text()).toBe(docOf(t2));
  });

  const BLANKS = tableOfRows([...HEAD3, '| a0 | a1 | a2 |', '|  |  |  |', '|  |  |  |', '|  |  |  |']);

  it('identical blank rows: B adds a row among them and types in it; A\'s draft is not written over B\'s text', async () => {
    const { a, b } = pair(docOf(BLANKS));
    const field = openCell(a, 1, 1);
    type(field, 'DRAFT');
    edit(b, (t) => insertRow(t, 0));
    await settle();
    edit(b, (t) => setCell(t, 1, 1, 'B-TYPED'));
    await settle();
    expect(a.open()).toBeNull();
    expect(toastOf(a)?.message).toBe(t('table.openCellRemoved'));
    expect(a.text()).not.toContain('DRAFT');
    expect(a.text()).toContain('B-TYPED');
    expect(a.text()).toBe(b.text());
  });

  it('identical blank rows: B deletes the one above A\'s: the cell closes and nothing is written', async () => {
    const two = tableOfRows([...HEAD3, '| a0 | a1 | a2 |', '|  |  |  |', '|  |  |  |']);
    const { a, b } = pair(docOf(two));
    type(openCell(a, 2, 1), 'DRAFT');
    edit(b, (t) => deleteRow(t, 1));
    await settle();
    expect(a.open()).toBeNull();
    expect(a.text()).not.toContain('DRAFT');
    expect(a.text()).toBe(b.text());
  });

  it('identical blank rows: a neighbour edit that keeps the row count leaves the cell open', async () => {
    const { a, b } = pair(docOf(BLANKS));
    const field = openCell(a, 2, 1);
    type(field, 'DRAFT');
    edit(b, (t) => setCell(t, 0, 0, 'REMOTE'));
    await settle();
    expect(a.field()).toBe(field);
    expect(a.open()).toBe('2,1');
  });

  it('a cell that is gone with nothing typed closes without a toast', async () => {
    const { a, b } = pair();
    openCell(a, 1, 1);
    edit(b, (t) => deleteRow(t, 1));
    await settle();
    expect(a.open()).toBeNull();
    expect(toastOf(a)).toBeNull();
  });

  it('the toast of a lost draft carries a Copy button that puts the draft on the clipboard', async () => {
    const { a, b } = pair();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: (text: string) => (copied.push(text), Promise.resolve()) },
    });
    type(openCell(a, 1, 1), 'my draft');
    edit(b, (t) => deleteRow(t, 1));
    await settle();
    const toast = toastOf(a)!;
    expect(toast.button?.textContent).toBe(t('table.copyDraft'));
    toast.button!.click();
    expect(copied).toEqual(['my draft']);
    expect(toastOf(a)).toBeNull();
  });
});

/* ------------------------------------------ the full probe list, as one table -- */

interface Probe {
  name: string;
  doc: string;
  /** The cell A opens (body row, column; header is -1) and whether A types a draft in it. */
  cell: [number, number];
  draft?: boolean;
  /** What happens to the document in B's window. */
  remote: (b: Peer) => void;
  /** Where A's cell is open afterwards (`row,col`), or null when it cannot be followed safely. */
  open: string | null;
  /** The document once A has left the cell. */
  final: string;
}

const TASKS = ['| who | task | state |', '| --- | --- | --- |', '| Alice | task1 | Open |', '| Alice | task2 | Open |', '| Bob | task3 | Open |'];
const TWO_BLANKS = [...HEAD3, '| a0 | a1 | a2 |', '|  |  |  |', '|  |  |  |'];
const BLANK_ROWS = [...HEAD3, '| a0 | a1 | a2 |', '|  |  |  |', '|  |  |  |', '|  |  |  |'];
const X1 = ['| x | y |', '| --- | --- |', '| x0 | y0 |', '| x1 | y1 |'];
const P1 = ['| p | q |', '| --- | --- |', '| p0 | q0 |', '| p1 | q1 |'];
const same = (rows: string[]) => docOf(tableOfRows(rows));
const dropFirstTable = (first: string[], second: string[]) => (b: Peer) => {
  const doc = b.text();
  b.view.dispatch({ changes: { from: doc.indexOf(tableOfRows(first)), to: doc.indexOf(tableOfRows(second)), insert: '' } });
};
const withTable = (p: (t: GfmTable) => GfmTable) => (b: Peer) => edit(b, p);
const R = (...cells: string[]) => `| ${cells.join(' | ')} |`;

const PROBES: Probe[] = [
  { name: 'P1 identical blank rows: B deletes the blank row above A\'s', doc: docOf(tableOfRows(BLANK_ROWS)), cell: [2, 1], remote: withTable((t) => deleteRow(t, 1)), open: null, final: same([...HEAD3, R('a0', 'a1', 'a2'), R('', '', ''), R('', '', '')]) },
  { name: 'P1b two blank rows, A in the lower, B deletes the upper', doc: docOf(tableOfRows(TWO_BLANKS)), cell: [2, 1], remote: withTable((t) => deleteRow(t, 1)), open: null, final: same([...HEAD3, R('a0', 'a1', 'a2'), R('', '', '')]) },
  { name: 'P3a two tables, B deletes the first with the blank line after it', doc: docOf(tableOfRows(X1), tableOfRows(P1)), cell: [1, 1], remote: dropFirstTable(X1, P1), open: null, final: same(P1) },
  { name: 'P4 B edits a cell of A\'s row and deletes another row in one write', doc: DOC, cell: [1, 1], remote: withTable((t) => deleteRow(setCell(t, 1, 2, 'REMOTE'), 2)), open: '1,1', final: same([...HEAD3, R('a0', 'a1', 'a2'), R('b0', 'DRAFT', 'REMOTE')]) },
  {
    name: 'P5 agent-style rewrite: a column changes in every row and a row is appended', doc: DOC, cell: [1, 1],
    remote: withTable((t) => { let n = t; for (let r = 0; r < 3; r++) n = setCell(n, r, 2, `done-${r}`); return setCell(insertRow(n, 2), 3, 0, 'new'); }),
    open: '1,1', final: same([...HEAD3, R('a0', 'a1', 'done-0'), R('b0', 'DRAFT', 'done-1'), R('c0', 'c1', 'done-2'), R('new', '', '')]),
  },
  { name: 'P6 B moves A\'s row to the end', doc: DOC, cell: [1, 1], remote: withTable((t) => moveRow(t, 1, 2)), open: '2,1', final: same([...HEAD3, R('a0', 'a1', 'a2'), R('c0', 'c1', 'c2'), R('b0', 'DRAFT', 'b2')]) },
  { name: 'P7 B moves A\'s column to the front', doc: DOC, cell: [1, 1], remote: withTable((t) => moveColumn(t, 1, 0)), open: '1,0', final: same(['| h1 | h0 | h2 |', '| --- | --- | --- |', R('a1', 'a0', 'a2'), R('DRAFT', 'b0', 'b2'), R('c1', 'c0', 'c2')]) },
  { name: 'P8 B deletes A\'s row, nothing typed', doc: DOC, cell: [1, 1], draft: false, remote: withTable((t) => deleteRow(t, 1)), open: null, final: same([...HEAD3, R('a0', 'a1', 'a2'), R('c0', 'c1', 'c2')]) },
  { name: 'A1 B deletes A\'s row and edits the next, similar one in one write: not the neighbour\'s row', doc: docOf(tableOfRows(TASKS)), cell: [0, 1], remote: withTable((t) => setCell(deleteRow(t, 0), 0, 2, 'Done')), open: null, final: same(['| who | task | state |', '| --- | --- | --- |', R('Alice', 'task2', 'Done'), R('Bob', 'task3', 'Open')]) },
  { name: 'A2a a column is inserted and a cell of A\'s row edited in one write', doc: DOC, cell: [1, 1], remote: withTable((t) => setCell(insertColumn(t, -1), 1, 3, 'REMOTE')), open: '1,2', final: same(['|  | h0 | h1 | h2 |', '| --- | --- | --- | --- |', R('', 'a0', 'a1', 'a2'), R('', 'b0', 'DRAFT', 'REMOTE'), R('', 'c0', 'c1', 'c2')]) },
  { name: 'A2b a column is inserted and another row deleted in one write', doc: DOC, cell: [1, 1], remote: withTable((t) => deleteRow(insertColumn(t, -1), 2)), open: '1,2', final: same(['|  | h0 | h1 | h2 |', '| --- | --- | --- | --- |', R('', 'a0', 'a1', 'a2'), R('', 'b0', 'DRAFT', 'b2')]) },
  { name: 'A3a two tables with the same header: B deletes the first', doc: docOf(tableOfRows(['| who | state |', '| --- | --- |', '| x0 | y0 |', '| x1 | y1 |']), tableOfRows(['| who | state |', '| --- | --- |', '| p0 | q0 |', '| p1 | q1 |'])), cell: [1, 1], remote: dropFirstTable(['| who | state |', '| --- | --- |', '| x0 | y0 |', '| x1 | y1 |'], ['| who | state |', '| --- | --- |', '| p0 | q0 |', '| p1 | q1 |']), open: null, final: same(['| who | state |', '| --- | --- |', '| p0 | q0 |', '| p1 | q1 |']) },
  { name: 'A3b two tables, different headers, one value in common', doc: docOf(tableOfRows(['| x | y |', '| --- | --- |', '| x0 | Done |', '| x1 | y1 |']), tableOfRows(['| p | q |', '| --- | --- |', '| p0 | Done |', '| p1 | q1 |'])), cell: [1, 1], remote: dropFirstTable(['| x | y |', '| --- | --- |', '| x0 | Done |', '| x1 | y1 |'], ['| p | q |', '| --- | --- |', '| p0 | Done |', '| p1 | q1 |']), open: null, final: same(['| p | q |', '| --- | --- |', '| p0 | Done |', '| p1 | q1 |']) },
  { name: 'A3c two tables with only a blank row in common', doc: docOf(tableOfRows(['| x | y |', '| --- | --- |', '| x0 | y0 |', '|  |  |']), tableOfRows(['| p | q |', '| --- | --- |', '| p0 | q0 |', '|  |  |'])), cell: [1, 1], remote: dropFirstTable(['| x | y |', '| --- | --- |', '| x0 | y0 |', '|  |  |'], ['| p | q |', '| --- | --- |', '| p0 | q0 |', '|  |  |']), open: null, final: same(['| p | q |', '| --- | --- |', '| p0 | q0 |', '|  |  |']) },
  { name: 'A4 B merges A\'s cell into the one above', doc: DOC, cell: [1, 1], remote: withTable((t) => mergeRange(t, { top: 0, left: 1, bottom: 1, right: 1 })), open: null, final: '' },
  { name: 'A4b B merges A\'s cell with the one on its left', doc: DOC, cell: [1, 1], remote: withTable((t) => mergeRange(t, { top: 1, left: 0, bottom: 1, right: 1 })), open: null, final: '' },
  { name: 'A5 B renames a header cell and appends a row in one write', doc: DOC, cell: [1, 1], remote: withTable((t) => insertRow(setCell(t, HEADER_ROW, 1, 'RENAMED'), 2)), open: '1,1', final: same(['| h0 | RENAMED | h2 |', '| --- | --- | --- |', R('a0', 'a1', 'a2'), R('b0', 'DRAFT', 'b2'), R('c0', 'c1', 'c2'), R('', '', '')]) },
  { name: 'A6 B deletes the last row while A is in it', doc: DOC, cell: [2, 1], remote: withTable((t) => deleteRow(t, 2)), open: null, final: same([...HEAD3, R('a0', 'a1', 'a2'), R('b0', 'b1', 'b2')]) },
  { name: 'B1 an agent deletes A\'s row and rewrites the next so it resembles A\'s row; repeated values do not identify a row', doc: docOf(tableOfRows(['| who | task | state | note |', '| --- | --- | --- | --- |', R('Alice', 'task1', 'Open', 'n1'), R('Alice', 'task2', 'Done', 'n2'), R('Bob', 'task3', 'Open', 'n3')])), cell: [0, 3], remote: withTable((t) => setCell(setCell(setCell(deleteRow(t, 0), 0, 1, 'task2-renamed'), 0, 2, 'Open'), 0, 3, 'n2-new')), open: null, final: same(['| who | task | state | note |', '| --- | --- | --- | --- |', R('Alice', 'task2-renamed', 'Open', 'n2-new'), R('Bob', 'task3', 'Open', 'n3')]) },
  { name: 'B2 a fresh table with only blank body rows: B fills another cell, A\'s cell stays open', doc: docOf(tableOfRows([...HEAD3, '|  |  |  |', '|  |  |  |'])), cell: [0, 1], remote: withTable((t) => setCell(t, 1, 0, 'x')), open: '0,1', final: same([...HEAD3, R('', 'DRAFT', ''), R('x', '', '')]) },
  { name: 'A7 blank-row template: B appends a row at the end (which blank row it is cannot be told)', doc: docOf(tableOfRows(BLANK_ROWS)), cell: [1, 1], remote: withTable((t) => insertRow(t, 3)), open: null, final: same([...BLANK_ROWS, '|  |  |  |']) },
];

describe('every case of a remote change under an open cell', () => {
  for (const probe of PROBES) {
    it(probe.name, async () => {
      const { a, b } = pair(probe.doc);
      const draft = probe.draft !== false;
      const field = openCell(a, probe.cell[0], probe.cell[1]);
      if (draft) type(field, 'DRAFT');
      probe.remote(b);
      await settle();
      expect(a.text()).toBe(b.text());
      expect(a.open()).toBe(probe.open);
      const beforeLeaving = a.text();
      if (probe.open === null) {
        // Nothing is written anywhere; a typed draft is offered back, an untouched cell leaves no toast.
        expect(a.text()).not.toContain('DRAFT');
        const toast = toastOf(a);
        if (draft) {
          expect(toast?.button?.textContent).toBe(t('table.copyDraft'));
        } else {
          expect(toast).toBeNull();
        }
        field.dispatchEvent(new FocusEvent('blur'));
        await settle();
        expect(a.text()).toBe(beforeLeaving);
      } else {
        expect(a.field()).toBe(field);
        field.dispatchEvent(new FocusEvent('blur'));
        await settle();
        expect(a.text()).toBe(probe.final);
      }
      if (probe.final) expect(a.text()).toBe(probe.final);
      else expect(a.text()).not.toContain('DRAFT');
      expect(b.text()).toBe(a.text());
    });
  }
});

/* ------------------------------------------------------------- keyboard -- */

const tabKey = (field: HTMLElement, shiftKey = false) => key(field, { key: 'Tab', shiftKey });

describe('Tab / Shift+Tab between cells', () => {
  it('Tab with a draft writes it and opens the next cell on the right', async () => {
    const { a, b } = pair();
    type(openCell(a, 0, 0), 'DRAFT');
    const event = tabKey(a.field()!);
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(a.rows()!.body).toEqual(withCell(GRID, 0, 0, 'DRAFT'));
    expect(a.open()).toBe('0,1');
    expect(a.field()!.value).toBe('a1');
    expect(b.text()).toBe(a.text());
  });

  it('Tab without a draft moves on and does not touch the document', async () => {
    const { a } = pair();
    openCell(a, 0, 0);
    tabKey(a.field()!);
    await settle();
    expect(a.text()).toBe(DOC);
    expect(a.open()).toBe('0,1');
  });

  it('Tab off the end of a row continues in the first cell of the next row', async () => {
    const { a } = pair();
    openCell(a, 0, 2);
    tabKey(a.field()!);
    await settle();
    expect(a.open()).toBe('1,0');
  });

  it('Tab off the header continues in the first body row', async () => {
    const { a } = pair();
    openCell(a, HEADER_ROW, 2);
    tabKey(a.field()!);
    await settle();
    expect(a.open()).toBe('0,0');
  });

  it('Shift+Tab walks backwards, from the first body cell up into the last header cell', async () => {
    const { a } = pair();
    type(openCell(a, 0, 0), 'DRAFT');
    tabKey(a.field()!, true);
    await settle();
    expect(a.open()).toBe('-1,2');
    expect(a.rows()!.body).toEqual(withCell(GRID, 0, 0, 'DRAFT'));
  });

  it('Shift+Tab in the very first cell writes the draft and leaves the grid (no cell open)', async () => {
    const { a } = pair();
    type(openCell(a, HEADER_ROW, 0), 'DRAFT');
    tabKey(a.field()!, true);
    await settle();
    expect(a.open()).toBeNull();
    expect(a.rows()!.header).toEqual(['DRAFT', 'h1', 'h2']);
  });

  it('Tab in the last cell appends an empty row, writes the draft and opens the new row\'s first cell', async () => {
    const { a, b } = pair();
    type(openCell(a, 2, 2), 'DRAFT');
    tabKey(a.field()!);
    await settle();
    expect(a.rows()!.body).toEqual([...withCell(GRID, 2, 2, 'DRAFT'), BLANK3]);
    expect(a.open()).toBe('3,0');
    expect(b.text()).toBe(a.text());
  });

  it('Tab in the last cell appends a row even when nothing was typed', async () => {
    const { a } = pair();
    openCell(a, 2, 2);
    tabKey(a.field()!);
    await settle();
    expect(a.rows()!.body).toEqual([...GRID, BLANK3]);
    expect(a.open()).toBe('3,0');
  });

  it('a stray Tab at the end of the new row keeps growing the table one row per Tab', async () => {
    const { a } = pair();
    openCell(a, 2, 2);
    tabKey(a.field()!);
    await settle();
    for (const col of [0, 1, 2]) {
      expect(a.open()).toBe(`3,${col}`);
      tabKey(a.field()!);
      await settle();
    }
    expect(a.rows()!.body).toHaveLength(5);
    expect(a.open()).toBe('4,0');
  });
});

/** The same table as DOC, but as a person types it: not padded, so the first write pads every column. */
const RAW_DOC = [
  '# page',
  '',
  '| h0 | h1 | h2 |',
  '| --- | --- | --- |',
  '| a0 | a1 | a2 |',
  '| b0 | b1 | b2 |',
  '| c0 | c1 | c2 |',
  '',
  'tail',
  '',
].join('\n');

describe('writes from a table that is not padded yet', () => {
  it('A writes a cell, B writes another, A undoes: every cell\'s text is in its own cell', async () => {
    const { a, b } = pair(RAW_DOC);
    await commit(a, 1, 1, 'MINE');
    edit(b, (t) => setCell(t, 0, 0, 'THEIRS'));
    await settle();
    runUndo(a.view);
    await settle();
    expect(a.rows()!.header).toEqual(['h0', 'h1', 'h2']);
    expect(a.rows()!.body).toEqual(withCell(GRID, 0, 0, 'THEIRS'));
    expect(b.text()).toBe(a.text());
  });

  it('A deletes a column while B sets a cell of the same row: no character of one cell lands inside another', async () => {
    const { a, b } = pair(RAW_DOC);
    edit(a, (t) => deleteColumn(t, 1));
    edit(b, (t) => setCell(t, 1, 2, 'Y'));
    await settle();
    expect(a.text()).toBe(b.text());
    const body = a.rows()!.body;
    for (const row of body) for (const cell of row) expect(['a0', 'a2', 'b0', 'c0', 'c2', 'Y', 'b2', '']).toContain(cell);
    // B's text is whole and sits in the row it was written in; the old text of its cell never leaks into another.
    expect(a.text()).toContain('Y');
    expect(a.text().match(/Y/g)).toHaveLength(1);
    expect(a.text()).not.toMatch(/bY|a2Y|c2Y/);
  });

  it('A moves a column while B sets a cell: B\'s text is not mixed with a neighbour\'s', async () => {
    const { a, b } = pair(RAW_DOC);
    edit(a, (t) => ({ ...t, header: [...t.header.slice(1), t.header[0]], align: [...t.align.slice(1), t.align[0]], rows: t.rows.map((r) => [...r.slice(1), r[0]]) }));
    edit(b, (t) => setCell(t, 0, 1, 'Z'));
    await settle();
    expect(a.text()).toBe(b.text());
    expect(a.text().match(/Z/g)).toHaveLength(1);
    expect(a.text()).not.toMatch(/aZ|Z1|a1Z/);
  });

  it('KNOWN LIMIT: a row deleted by A while B edits a cell in it: B\'s text joins the next row', async () => {
    const { a, b } = pair(DOC);
    edit(a, (t) => deleteRow(t, 1));
    edit(b, (t) => setCell(t, 1, 1, 'LATE'));
    await settle();
    expect(a.text()).toBe(b.text());
    expect(a.text()).toContain('LATE');
    expect(a.rows()!.body).not.toEqual([GRID[0], GRID[2]]);
  });
});

describe('a local cell write and a remote position', () => {
  it('a caret of B inside an untouched row keeps its place when A writes a cell of another row', async () => {
    const { a, b } = pair();
    // B's caret sits in the middle of the `c1` cell of the last row.
    const at = b.text().indexOf('c1') + 1;
    const rel = Y.createRelativePositionFromTypeIndex(b.ytext, at);

    await commit(a, 0, 0, 'A0'); // same width: only the first body row changes
    await settle();

    const abs = Y.createAbsolutePositionFromRelativePosition(rel, b.ydoc)!;
    expect(abs.index).toBe(b.text().indexOf('c1') + 1);
    expect(b.text()).toBe(docWith([[0, 0, 'A0']]));
  });

  it('a comment-anchor-like range around a cell of an untouched row survives the write', async () => {
    const { a, b } = pair();
    const from = b.text().indexOf('b2');
    const start = Y.createRelativePositionFromTypeIndex(b.ytext, from);
    const end = Y.createRelativePositionFromTypeIndex(b.ytext, from + 2);
    await commit(a, 2, 1, 'C1');
    await settle();
    const s = Y.createAbsolutePositionFromRelativePosition(start, b.ydoc)!.index;
    const e = Y.createAbsolutePositionFromRelativePosition(end, b.ydoc)!.index;
    expect(b.text().slice(s, e)).toBe('b2');
  });
});

describe('Escape in a cell', () => {
  it('throws the typed text away: nothing is written, the cell closes, the old text is shown again', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'DRAFT');
    const event = key(field, { key: 'Escape' });
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(a.open()).toBeNull();
    expect(a.text()).toBe(DOC);
    expect(b.text()).toBe(DOC);
    expect(a.cell(1, 1)!.textContent).toContain('b1');
    expect(a.cell(1, 1)!.textContent).not.toContain('DRAFT');
  });

  it('a blur that follows Escape does not bring the draft back', async () => {
    const { a } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'DRAFT');
    key(field, { key: 'Escape' });
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.text()).toBe(DOC);
  });

  it('after Escape the same cell can be opened again and starts from the stored text, not the discarded draft', async () => {
    const { a } = pair();
    type(openCell(a, 1, 1), 'DRAFT');
    key(a.field()!, { key: 'Escape' });
    const again = openCell(a, 1, 1);
    expect(again.value).toBe('b1');
  });

  it('Escape does not rescue the draft when a remote edit lands afterwards', async () => {
    const { a, b } = pair();
    type(openCell(a, 1, 1), 'DRAFT');
    key(a.field()!, { key: 'Escape' });
    edit(b, (t) => setCell(t, 0, 0, 'REMOTE'));
    await settle();
    expect(a.rows()!.body).toEqual(withCell(GRID, 0, 0, 'REMOTE'));
  });

  it('Escape on an untouched cell leaves the document alone', async () => {
    const { a } = pair();
    key(openCell(a, 1, 1), { key: 'Escape' });
    expect(a.open()).toBeNull();
    expect(a.text()).toBe(DOC);
  });
});

describe('Enter in a cell', () => {
  it('Enter breaks the line inside the cell and writes nothing until the cell is left', async () => {
    const { a } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'one');
    field.setSelectionRange(3, 3);
    const event = key(field, { key: 'Enter' });
    expect(event.defaultPrevented).toBe(true);
    expect(a.open()).toBe('1,1');
    expect(a.field()!.value).toBe('one\n');
    expect(a.text()).toBe(DOC);
  });

  it('a break typed into a cell is stored as <br> and shown as two lines again on reopen', async () => {
    const { a } = pair();
    const field = openCell(a, 1, 1);
    field.value = 'one\ntwo';
    field.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'o' }));
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.rows()!.body[1][1]).toBe('one<br>two');
    expect(a.cell(1, 1)!.dataset.raw).toBe('one<br>two');
    expect(openCell(a, 1, 1).value).toBe('one\ntwo');
  });

  it('Ctrl+Enter writes the draft and opens the cell below', async () => {
    const { a } = pair();
    type(openCell(a, 0, 1), 'DRAFT');
    key(a.field()!, { key: 'Enter', ctrlKey: true });
    await settle();
    expect(a.rows()!.body).toEqual(withCell(GRID, 0, 1, 'DRAFT'));
    expect(a.open()).toBe('1,1');
  });

  it('Ctrl+Enter in the last row appends a row and opens it', async () => {
    const { a } = pair();
    type(openCell(a, 2, 1), 'DRAFT');
    key(a.field()!, { key: 'Enter', ctrlKey: true });
    await settle();
    expect(a.rows()!.body).toEqual([...withCell(GRID, 2, 1, 'DRAFT'), BLANK3]);
    expect(a.open()).toBe('3,1');
  });
});

describe('leaving a cell by clicking elsewhere', () => {
  it('blur writes the draft, closes the cell and shows the new text', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'DRAFT');
    expect(a.text()).toBe(DOC); // nothing is written while typing
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.open()).toBeNull();
    expect(a.rows()!.body).toEqual(withCell(GRID, 1, 1, 'DRAFT'));
    expect(a.cell(1, 1)!.textContent).toContain('DRAFT');
    expect(b.text()).toBe(a.text());
  });

  it('a blur without typing writes nothing', async () => {
    const { a } = pair();
    openCell(a, 1, 1).dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.text()).toBe(DOC);
    expect(a.open()).toBeNull();
  });

  it('clicking straight into another cell writes the first draft and opens the second', async () => {
    const { a } = pair();
    type(openCell(a, 0, 0), 'DRAFT');
    openCell(a, 2, 2);
    await settle();
    expect(a.rows()!.body).toEqual(withCell(GRID, 0, 0, 'DRAFT'));
    expect(a.open()).toBe('2,2');
  });

  it('emptying a cell writes an empty cell', async () => {
    const { a } = pair();
    const field = openCell(a, 1, 1);
    type(field, '');
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.rows()!.body).toEqual(withCell(GRID, 1, 1, ''));
  });
});

/* ------------------------------------------------------- undo and redo -- */

const runUndo = undo;
const runRedo = redo;

async function commit(p: Peer, row: number, col: number, value: string): Promise<void> {
  const field = openCell(p, row, col);
  type(field, value);
  field.dispatchEvent(new FocusEvent('blur'));
  await settle();
}

/** A document whose table is the three-by-three one with the given cells changed. */
const docWith = (cells: Array<[number, number, string]>): string => {
  let body = GRID;
  for (const [row, col, value] of cells) body = withCell(body, row, col, value);
  return ['# page', '', pad(['| h0 | h1 | h2 |', '| --- | --- | --- |', ...body.map((r) => `| ${r.join(' | ')} |`)]), '', 'tail', ''].join('\n');
};

describe('undo and redo with a second peer', () => {
  it('undo of A\'s own cell edit, when nothing else happened, restores the document exactly', async () => {
    const { a } = pair();
    await commit(a, 1, 1, 'MINE');
    runUndo(a.view);
    await settle();
    expect(a.text()).toBe(DOC);
  });

  it('A edits, B edits ANOTHER cell and a column grows, A undoes: only A\'s characters go back, the table stays a table', async () => {
    const { a, b } = pair();
    await commit(a, 1, 1, 'MINE');
    edit(b, (t) => setCell(t, 0, 0, 'THEIRS'));
    await settle();
    const current = docWith([[0, 0, 'THEIRS'], [1, 1, 'MINE']]);
    expect(a.text()).toBe(current);

    runUndo(a.view);
    await settle();

    expect(a.text()).toBe(docWith([[0, 0, 'THEIRS']]));
    expect(b.text()).toBe(a.text());
  });

  it('A types into the widest cell of a column (width grows), B edits another row, A undoes: the document is clean', async () => {
    const { a, b } = pair();
    await commit(a, 2, 2, 'WIDER-THAN-ALL');
    edit(b, (t) => setCell(t, 0, 0, 'T0'));
    await settle();
    expect(a.text()).toBe(docWith([[0, 0, 'T0'], [2, 2, 'WIDER-THAN-ALL']]));

    runUndo(a.view);
    await settle();

    expect(a.text()).toBe(docWith([[0, 0, 'T0']]));
    expect(b.text()).toBe(a.text());
  });

  it('redo after that undo brings A\'s edit back, so the bytes end up right', async () => {
    const { a, b } = pair();
    await commit(a, 1, 1, 'MINE');
    edit(b, (t) => setCell(t, 0, 0, 'THEIRS'));
    await settle();
    const current = docWith([[0, 0, 'THEIRS'], [1, 1, 'MINE']]);
    runUndo(a.view);
    runRedo(a.view);
    await settle();
    expect(a.text()).toBe(current);
    expect(b.text()).toBe(current);
  });

  it('KNOWN LIMIT: A edits cell X, B overwrites the SAME cell, A undoes: the old text comes back beside B\'s (the table stays a table, the cell holds both)', async () => {
    const { a, b } = pair();
    await commit(a, 1, 1, 'MINE');
    edit(b, (t) => setCell(t, 1, 1, 'THEIRS'));
    await settle();
    const current = docWith([[1, 1, 'THEIRS']]);
    expect(a.text()).toBe(current);
    runUndo(a.view);
    await settle();
    // Two people wrote the same characters: Yjs cannot tell A's undo from a new write there.
    expect(a.rows()!.body[1][1]).toBe('b1 THEIRS');
    expect(a.rows()!.body[0]).toEqual(GRID[0]);
    expect(a.text()).not.toContain('||');
    expect(b.text()).toBe(a.text());
  });

  it('undo never reverts B\'s edit: with nothing of A\'s on the stack it changes nothing', async () => {
    const { a, b } = pair();
    edit(b, (t) => setCell(t, 0, 0, 'THEIRS'));
    await settle();
    const before = a.text();
    runUndo(a.view);
    await settle();
    expect(a.text()).toBe(before);
    expect(b.text()).toBe(before);
  });

  it('Mod-Z in an open cell with nothing typed hands off to the document undo, with the same clean result', async () => {
    const { a, b } = pair();
    await commit(a, 1, 1, 'MINE');
    edit(b, (t) => setCell(t, 0, 0, 'THEIRS'));
    await settle();
    const current = docWith([[0, 0, 'THEIRS'], [1, 1, 'MINE']]);

    const field = openCell(a, 2, 2);
    undoKey(field);
    await settle();
    expect(a.open()).toBeNull();
    expect(a.text()).toBe(docWith([[0, 0, 'THEIRS']]));
    expect(b.text()).toBe(a.text());
  });

  it('Mod-Z inside a cell undoes the typing first and touches neither the document nor B\'s edit', async () => {
    const { a, b } = pair();
    edit(b, (t) => setCell(t, 0, 0, 'THEIRS'));
    await settle();
    const before = a.text();
    const field = openCell(a, 2, 2);
    type(field, 'typed');
    undoKey(field);
    expect(field.value).toBe('c2');
    expect(a.text()).toBe(before);
    expect(b.text()).toBe(before);
  });

  it('Mod-Shift-Z in a cell redoes the typed text', async () => {
    const { a } = pair();
    const field = openCell(a, 2, 2);
    type(field, 'typed');
    undoKey(field);
    redoKey(field);
    expect(field.value).toBe('typed');
  });

  it('a draft committed after a remote edit is an undo step of its own on A, and undoing it is clean', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'DRAFT');
    edit(b, (t) => setCell(t, 0, 0, 'THEIRS'));
    await settle();
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.text()).toBe(docWith([[0, 0, 'THEIRS'], [1, 1, 'DRAFT']]));
    runUndo(a.view);
    await settle();
    expect(a.text()).toBe(docWith([[0, 0, 'THEIRS']]));
    expect(b.text()).toBe(a.text());
  });
});
