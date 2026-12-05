// @vitest-environment jsdom
/**
 * A table cell written into the document on every keystroke (editor cleanup,
 * stage 4, step 10), behind the `tableLiveWrite` flag. Two real `EditorView`s
 * over two Y.Docs joined by an update relay, as in `table-collab.dom.test.ts`:
 * A has a cell open, B is the other person (or the reader of the document).
 *
 * With the flag off nothing here applies; the existing cell, draft and collab
 * tests pin that side and run unchanged.
 */
import { Compartment, EditorSelection, EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorView, keymap } from '@codemirror/view';
import { undo as docUndo, undoFacet, undoKeymap } from '../collab/undo';
import { formatCommand } from '../format-toolbar';
import { folioCollab } from '../collab-sync';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  deleteColumn,
  deleteRow,
  insertColumn,
  insertRow,
  parseGfmTable,
  serializeGfmTable,
  setCell,
  type GfmTable,
} from './model/gfm-table';
import { lineChanges } from './model/line-changes';
import { quoteLines, tableRangeAt, unquoteLines } from '../live-decorations';
import { livePreview, livePreviewConfig } from '../live-preview';
import { markdownEditorExtensions } from '../markdown-setup';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const CONTEXT = { space: 'eng', pagePath: 'a.md', pageId: 'P1' };
const pad = (rows: string[]) => serializeGfmTable(parseGfmTable(rows.join('\n'))!);
const TABLE = pad([
  '| h0 | h1 | h2 |',
  '| --- | --- | --- |',
  '| a0 | a1 | a2 |',
  '| b0 | b1 | b2 |',
  '| c0 | c1 | c2 |',
]);
const DOC = ['# page', '', TABLE, '', 'tail', ''].join('\n');

interface Peer {
  view: EditorView;
  ydoc: Y.Doc;
  host: HTMLElement;
  text(): string;
  cell(row: number, col: number): HTMLTableCellElement | null;
  field(): HTMLTextAreaElement | null;
  open(): string | null;
  rows(): { header: string[]; body: string[][] } | null;
}

const views: EditorView[] = [];
const docs: Y.Doc[] = [];

function tableRange(view: EditorView) {
  const tree = ensureSyntaxTree(view.state, view.state.doc.length, 5000)!;
  return tableRangeAt(view.state.doc, tree, view.state.doc.toString().indexOf('\n| ') + 1);
}

function tableIn(view: EditorView): GfmTable | null {
  const range = tableRange(view);
  if (!range) return null;
  const written = view.state.doc.sliceString(range.from, range.to);
  return parseGfmTable(range.prefix ? unquoteLines(written) : written);
}

function peer(name: string, ydoc: Y.Doc, initial: string, captureTimeout: number): Peer {
  docs.push(ydoc);
  const ytext = ydoc.getText('content');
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
        folioCollab(ytext, new Awareness(ydoc), { undoManager: new Y.UndoManager(ytext, { captureTimeout }) }),
      ],
      selection: EditorSelection.single(0),
    }),
    parent: host,
  });
  views.push(view);
  const self: Peer = {
    view,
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

function pair(captureTimeout = 0, initial = DOC): { a: Peer; b: Peer } {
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
  return { a: peer('A', docA, initial, captureTimeout), b: peer('B', docB, initial, captureTimeout) };
}

beforeEach(() => localStorage.setItem('folio:flag:tableLiveWrite', '1'));

afterEach(() => {
  localStorage.clear();
  for (const view of views.splice(0)) view.destroy();
  for (const doc of docs.splice(0)) doc.destroy();
  document.body.replaceChildren();
});

/** What B's own widget would write for `mutate` (`applyEdit`'s body on B's state). */
function edit(p: Peer, mutate: (table: GfmTable) => GfmTable): void {
  const range = tableRange(p.view)!;
  const written = p.view.state.doc.sliceString(range.from, range.to);
  const next = serializeGfmTable(mutate(parseGfmTable(range.prefix ? unquoteLines(written) : written)!));
  p.view.dispatch({
    changes: lineChanges(written, quoteLines(next, range.prefix)).map((c) => ({ from: range.from + c.from, to: range.from + c.to, insert: c.insert })),
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function openCell(p: Peer, row: number, col: number): HTMLTextAreaElement {
  p.cell(row, col)!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  return p.field()!;
}

/** The field's whole text replaced, as one input event does it. */
function type(field: HTMLTextAreaElement, value: string): void {
  field.value = value;
  field.dispatchEvent(new InputEvent('input', { bubbles: true, data: value.slice(-1) }));
}

function key(target: EventTarget, init: KeyboardEventInit & { key: string }): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

const undoKey = (target: EventTarget) => key(target, { key: 'z', code: 'KeyZ', metaKey: true });
const redoKey = (target: EventTarget) => key(target, { key: 'z', code: 'KeyZ', metaKey: true, shiftKey: true });

/** Counts the updates a document emits from its own side. */
function countUpdates(ydoc: Y.Doc): { n: () => number } {
  let n = 0;
  ydoc.on('update', (_u: Uint8Array, origin: unknown) => {
    if (origin !== 'relay') n++;
  });
  return { n: () => n };
}

describe('a cell written on every keystroke', () => {
  it('is in the other peer\'s document at once, with the cell still open', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'b1x');
    await settle();
    expect(b.rows()!.body[1][1]).toBe('b1x');
    expect(a.open()).toBe('1,1');
    type(field, 'b1xy');
    await settle();
    expect(b.rows()!.body[1][1]).toBe('b1xy');
    expect(a.text()).toBe(b.text());
    expect(a.field()).toBe(field);
  });

  it('puts the document caret under the table when the cell opens', () => {
    const { a } = pair();
    openCell(a, 1, 1);
    expect(a.view.state.selection.main.head).toBe(tableRange(a.view)!.to + 1);
  });

  it('with the flag off writes nothing until the cell is left', async () => {
    localStorage.setItem('folio:flag:tableLiveWrite', '0');
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'b1x');
    await settle();
    expect(b.rows()!.body[1][1]).toBe('b1');
    expect(a.text()).toBe(DOC);
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(b.rows()!.body[1][1]).toBe('b1x');
  });

  it('typing the longest cell wider leaves the other rows alone; leaving the cell aligns the column', async () => {
    const { a, b } = pair();
    const lines = (p: Peer) => p.text().split('\n');
    const before = lines(a);
    const field = openCell(a, 1, 1);
    type(field, 'b1-and-a-much-longer-text');
    await settle();
    const during = lines(a);
    for (const [i, line] of before.entries()) if (!line.includes('b0')) expect(during[i], `line ${i}`).toBe(line);
    expect(b.text()).toBe(a.text());

    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    const aligned = serializeGfmTable(tableIn(a.view)!);
    expect(a.text()).toContain(aligned);
    expect(a.rows()!.body[1][1]).toBe('b1-and-a-much-longer-text');
    expect(b.text()).toBe(a.text());
    // every row now has the widened column
    const widths = lines(a).filter((l) => l.startsWith('| ')).map((l) => l.length);
    expect(new Set(widths).size).toBe(1);
  });

  it('Tab writes nothing more than the alignment and opens the next cell', async () => {
    const { a } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'b1');
    const counter = countUpdates(a.ydoc);
    type(field, 'b1-long-enough');
    expect(counter.n()).toBe(1);
    key(field, { key: 'Tab' });
    await settle();
    expect(a.open()).toBe('1,2');
    expect(a.rows()!.body[1][1]).toBe('b1-long-enough');
    expect(counter.n()).toBe(2); // the keystroke, then the alignment
  });

  it('Enter breaks the line and what is typed after it is written', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    field.setSelectionRange(2, 2);
    key(field, { key: 'Enter' });
    type(field, 'b1\nx');
    await settle();
    expect(b.rows()!.body[1][1]).toBe('b1<br>x');
  });

  it('never shows the other peer an empty marker pair a button left at the caret', async () => {
    const { a, b } = pair();
    const seen: string[] = [];
    b.ydoc.getText('content').observe(() => seen.push(b.text()));
    const field = openCell(a, 1, 1);
    field.setSelectionRange(1, 1);
    key(field, { key: 'b', ctrlKey: true });
    key(field, { key: 'i', ctrlKey: true });
    await settle();
    expect(field.value).toContain('******');
    expect(b.text()).toBe(DOC);
    field.setSelectionRange(0, 0);
    document.dispatchEvent(new Event('selectionchange'));
    key(field, { key: 'Tab' });
    await settle();
    expect(b.text()).toBe(DOC);
    expect(seen.filter((text) => text.includes('**'))).toEqual([]);
  });

  it('an empty pair abandoned in the document leaves no undo step, and Undo does not bring it back', async () => {
    const { a, b } = pair();
    const manager = a.view.state.facet(undoFacet).undoManager;
    const at = DOC.indexOf('tail') + 4;
    a.view.dispatch({ changes: { from: at, insert: ' more' }, selection: EditorSelection.cursor(at + 5) });
    await settle();
    const steps = manager.undoStack.length;
    a.view.dispatch({ selection: EditorSelection.cursor(DOC.indexOf('tail') + 2) });
    formatCommand('bold')(a.view);
    formatCommand('italic')(a.view);
    expect(a.text()).toContain('ta******il');
    a.view.dispatch({ selection: EditorSelection.cursor(0) });
    await settle();
    expect(a.text()).toBe(DOC.replace('tail', 'tail more'));
    expect(manager.undoStack.length).toBe(steps);
    docUndo(a.view);
    await settle();
    expect(a.text()).toBe(DOC);
    expect(b.text()).toBe(DOC);
  });

  it('a pair that something was typed into keeps its undo steps', async () => {
    const { a } = pair();
    const manager = a.view.state.facet(undoFacet).undoManager;
    a.view.dispatch({ selection: EditorSelection.cursor(DOC.indexOf('tail') + 2) });
    formatCommand('bold')(a.view);
    const head = a.view.state.selection.main.head;
    a.view.dispatch({ changes: { from: head, insert: 'x' }, selection: EditorSelection.cursor(head + 1) });
    a.view.dispatch({ selection: EditorSelection.cursor(0) });
    await settle();
    expect(a.text()).toContain('ta**x**il');
    expect(manager.undoStack.length).toBeGreaterThan(0);
  });

  it('an empty pair abandoned in a live cell leaves no undo step', async () => {
    const { a, b } = pair();
    const manager = a.view.state.facet(undoFacet).undoManager;
    const field = openCell(a, 1, 1);
    field.setSelectionRange(1, 1);
    key(field, { key: 'b', ctrlKey: true });
    field.setSelectionRange(0, 0);
    document.dispatchEvent(new Event('selectionchange'));
    key(field, { key: 'Tab' });
    await settle();
    expect(manager.undoStack.length).toBe(0);
    expect(a.text()).toBe(DOC);
    expect(b.text()).toBe(DOC);
  });

  it('Escape closes the cell and keeps the text', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'b1-kept-by-escape');
    key(field, { key: 'Escape' });
    await settle();
    expect(a.open()).toBeNull();
    expect(a.rows()!.body[1][1]).toBe('b1-kept-by-escape');
    expect(b.text()).toBe(a.text());
    expect(a.host.querySelector('.folio-editor__toast')).toBeNull();
    // aligned on the way out
    expect(a.text()).toContain(serializeGfmTable(tableIn(a.view)!));
  });
});

describe('an IME composition in a live cell', () => {
  const compositionEvent = (type: string, data: string) => new CompositionEvent(type, { bubbles: true, data });

  function compose(field: HTMLTextAreaElement, text: string): Text {
    const span = field.querySelector<HTMLElement>('.cm-md-cell-line[data-line="0"] .cm-md-cell-text')!;
    const node = span.firstChild as Text;
    node.textContent = text + (node.textContent ?? '');
    const range = document.createRange();
    range.setStart(node, text.length);
    range.collapse(true);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    field.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertCompositionText', isComposing: true }));
    return node;
  }

  it('writes nothing while it is open and one change when it ends', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    const counter = countUpdates(a.ydoc);
    field.dispatchEvent(compositionEvent('compositionstart', ''));
    compose(field, 'に');
    compose(field, 'にほ');
    await settle();
    expect(counter.n()).toBe(0);
    expect(b.rows()!.body[1][1]).toBe('b1');

    field.dispatchEvent(compositionEvent('compositionend', 'にほ'));
    await settle();
    expect(counter.n()).toBe(1);
    expect(a.rows()!.body[1][1]).toMatch(/^にほ.*b1$|^.*にほ.*b1$/);
    expect(b.rows()!.body[1][1]).toBe(a.rows()!.body[1][1]);
    expect(b.text()).toBe(a.text());
  });

  it('a collaborator\'s edit of the cell mid-composition is left for after it', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    field.dispatchEvent(compositionEvent('compositionstart', ''));
    const node = compose(field, 'に');
    edit(b, (t) => setCell(t, 1, 1, 'REMOTE'));
    await settle();
    expect(a.field()).toBe(field);
    expect(node.isConnected).toBe(true);
    expect(field.value).toContain('に');
  });
});

describe('a collaborator\'s edit while a live cell is open', () => {
  it('an edit of the open cell goes into the field and the caret stays with its text', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'b1Z');
    field.setSelectionRange(3, 3);
    await settle();
    edit(b, (t) => setCell(t, 1, 1, 'XXb1Z'));
    await settle();
    expect(a.field()).toBe(field);
    expect(field.value).toBe('XXb1Z');
    expect(field.selectionStart).toBe(5);
    expect(a.rows()!.body[1][1]).toBe('XXb1Z');
    type(field, 'XXb1ZQ');
    await settle();
    expect(b.rows()!.body[1][1]).toBe('XXb1ZQ');
  });

  it('an edit before the caret in the same cell moves the caret, one after it does not', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'one two');
    field.setSelectionRange(3, 3);
    await settle();
    edit(b, (t) => setCell(t, 1, 1, 'one two three'));
    await settle();
    expect(field.value).toBe('one two three');
    expect(field.selectionStart).toBe(3);
  });

  it('an edit of another cell leaves the field, its text and its caret alone', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'b1!');
    edit(b, (t) => setCell(t, 0, 0, 'REMOTE'));
    await settle();
    expect(a.field()).toBe(field);
    expect(field.value).toBe('b1!');
    expect(a.rows()!.body[0][0]).toBe('REMOTE');
    expect(a.rows()!.body[1][1]).toBe('b1!');
  });

  it.each([
    ['a row inserted above', (t: GfmTable) => insertRow(t, -1), '2,1', 2],
    ['a column inserted to the left', (t: GfmTable) => insertColumn(t, 0), '1,2', 1],
    ['a row deleted above', (t: GfmTable) => deleteRow(t, 0), '0,1', 0],
  ])('%s: the cell follows its row and column, and what is typed next lands in it', async (_name, mutate, open, row) => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'b1x');
    await settle();
    edit(b, mutate);
    await settle();
    expect(a.open()).toBe(open);
    expect(a.field()).toBe(field);
    type(field, 'b1xy');
    await settle();
    const [r, c] = open.split(',').map(Number);
    expect(a.rows()!.body[r][c]).toBe('b1xy');
    expect(b.rows()!.body[r][c]).toBe('b1xy');
    expect(r).toBe(row);
  });

  it('the cell\'s row deleted: the cell closes, and nothing is written into a neighbour', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'b1x');
    await settle();
    edit(b, (t) => deleteRow(t, 1));
    await settle();
    expect(a.open()).toBeNull();
    const text = a.text();
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.text()).toBe(text);
    expect(a.text()).not.toContain('b1x');
  });

  it('the cell\'s column deleted: the cell closes', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    type(field, 'b1x');
    await settle();
    edit(b, (t) => deleteColumn(t, 1));
    await settle();
    expect(a.open()).toBeNull();
    expect(a.text()).not.toContain('b1x');
  });
});

describe('undo in a live cell is the document\'s', () => {
  it('steps back one 400 ms group at a time, the cell stays open and follows the document', async () => {
    const { a, b } = pair(400);
    const field = openCell(a, 1, 1);
    type(field, 'b1a');
    type(field, 'b1ab'); // the same burst: one step
    await sleep(450);
    type(field, 'b1abc');
    await settle();
    expect(b.rows()!.body[1][1]).toBe('b1abc');

    undoKey(field);
    await settle();
    expect(a.rows()!.body[1][1]).toBe('b1ab');
    expect(field.value).toBe('b1ab');
    expect(a.field()).toBe(field);
    expect(b.rows()!.body[1][1]).toBe('b1ab');

    undoKey(field);
    await settle();
    expect(a.rows()!.body[1][1]).toBe('b1');
    expect(field.value).toBe('b1');
    expect(a.open()).toBe('1,1');

    redoKey(field);
    await settle();
    expect(field.value).toBe('b1ab');
    expect(b.rows()!.body[1][1]).toBe('b1ab');
  });

  it('restores the selection under the table, not inside it', async () => {
    const { a } = pair(400);
    const field = openCell(a, 1, 1);
    const below = tableRange(a.view)!.to + 1;
    type(field, 'b1x');
    await sleep(450);
    type(field, 'b1xy');
    undoKey(field);
    await settle();
    const { head } = a.view.state.selection.main;
    expect(head).toBeGreaterThanOrEqual(below);
    expect(a.view.state.doc.lineAt(head).text).not.toMatch(/^\|/);
  });

  it('typing after an undo goes on from the undone text', async () => {
    const { a, b } = pair(400);
    const field = openCell(a, 1, 1);
    type(field, 'b1x');
    await sleep(450);
    type(field, 'b1xy');
    undoKey(field);
    await settle();
    type(field, field.value + 'Z');
    await settle();
    expect(b.rows()!.body[1][1]).toBe('b1xZ');
  });
});

describe('review fixes', () => {
  const compositionEvent = (type: string, data: string) => new CompositionEvent(type, { bubbles: true, data });
  function compose(field: HTMLTextAreaElement, text: string): void {
    const node = field.querySelector<HTMLElement>('.cm-md-cell-line[data-line="0"] .cm-md-cell-text')!.firstChild as Text;
    node.textContent = text + (node.textContent ?? '');
    const range = document.createRange();
    range.setStart(node, text.length);
    range.collapse(true);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    field.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertCompositionText', isComposing: true }));
  }

  it('a collaborator\'s edit of the same cell during a composition is merged in when it ends', async () => {
    const { a, b } = pair();
    const field = openCell(a, 1, 1);
    field.setSelectionRange(0, 0);
    field.dispatchEvent(compositionEvent('compositionstart', ''));
    compose(field, '\u306B');
    edit(b, (t) => setCell(t, 1, 1, 'b1Z'));
    await settle();
    field.dispatchEvent(compositionEvent('compositionend', '\u306B'));
    await settle();
    expect(a.rows()!.body[1][1]).toBe('\u306Bb1Z');
    expect(field.value).toBe('\u306Bb1Z');
    expect(b.rows()!.body[1][1]).toBe('\u306Bb1Z');
  });

  it('typing next to an escaped pipe keeps the row whole', async () => {
    const T = pad(['| h0 | h1 |', '| --- | --- |', '| a \\| b | c |']);
    const { a, b } = pair(0, ['# page', '', T, '', 'tail', ''].join('\n'));
    const field = openCell(a, 0, 0);
    type(field, field.value.replace('a', 'ax'));
    await settle();
    expect(b.rows()!.body[0]).toEqual(['ax | b', 'c']);
  });

  it('a table deleted by a collaborator while a dirty cell is open: the next table is untouched', async () => {
    const T2 = pad(['| x0 | x1 | x2 |', '| --- | --- | --- |', '| p0 | p1 | p2 |', '| q0 | q1 | q2 |']);
    const { a, b } = pair(0, ['# page', '', TABLE, '', T2, '', 'tail', ''].join('\n'));
    const field = openCell(a, 1, 1);
    type(field, 'b1-longer-typed-text');
    await settle();
    const doc = b.view.state.doc.toString();
    b.view.dispatch({ changes: { from: doc.indexOf('| h0'), to: doc.indexOf('| x0'), insert: '' } });
    await settle();
    expect(a.text()).not.toContain('b1-longer-typed-text');
    expect(a.text()).toContain('q1');
    expect(field.isConnected && a.open()).toBeFalsy();
  });

  it('leaving the cell after typing: one undo takes back the typing, alignment included, and the table is valid', async () => {
    const { a, b } = pair(400);
    const field = openCell(a, 1, 1);
    type(field, 'b1-and-a-much-longer-text');
    await sleep(450);
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(a.text()).not.toBe(DOC);
    docUndo(a.view);
    await settle();
    expect(a.text()).toBe(DOC);
    expect(b.text()).toBe(DOC);
    expect(a.rows()!.body[1][1]).toBe('b1');
  });

  it('Escape after typing: one undo takes back the typing too', async () => {
    const { a } = pair(400);
    const field = openCell(a, 1, 1);
    type(field, 'b1-and-a-much-longer-text');
    await sleep(450);
    key(field, { key: 'Escape' });
    await settle();
    docUndo(a.view);
    await settle();
    expect(a.text()).toBe(DOC);
  });

  it.each([
    ['an image', '![pic](x.png)'],
    ['a fence', '```mermaid\ngraph TD\n```'],
    ['a heading', '## Next heading'],
  ])('%s right under the table is not revealed as source when a cell opens', async (_n, after) => {
    const marker = after.startsWith('!') ? '![pic]' : after.startsWith('`') ? '```mermaid' : '## Next';
    const { a } = pair(0, ['# page', '', TABLE, after, '', 'tail', ''].join('\n'));
    const before = a.view.contentDOM.textContent!.includes(marker);
    openCell(a, 1, 1);
    await settle();
    expect(a.view.contentDOM.textContent!.includes(marker)).toBe(before);
  });
});

describe('Tab in a live cell', () => {
  it('brings the next cell into view even when the commit writes nothing and the grid is not redrawn', async () => {
    const { a } = pair();
    const shown: Element[] = [];
    const proto = Element.prototype as unknown as { scrollIntoView?: () => void };
    const had = proto.scrollIntoView;
    proto.scrollIntoView = function (this: Element) {
      shown.push(this);
    };
    try {
      const field = openCell(a, 1, 1);
      type(field, 'b1x'); // written live: the commit on Tab has nothing left to write
      await settle();
      key(field, { key: 'Tab' });
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
      expect(shown).toContain(a.cell(1, 2));
    } finally {
      if (had) proto.scrollIntoView = had;
      else delete proto.scrollIntoView;
    }
  });
});
