// @vitest-environment jsdom
/**
 * Undo and redo over Yjs (editor cleanup, stage 5, step 1).
 *
 * The plugin that restores the selection after an undo is going to live in our
 * own module, so these tests pin its behaviour from the outside: a real
 * `EditorView` (or two, over two `Y.Doc` peers joined by an update relay),
 * driven only through the keyboard, the way a person uses it. Nothing here
 * imports the undo plugin itself, so the same file passes before and after the
 * move.
 */
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { undoKeymap } from './collab/undo';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { afterEach, describe, expect, it } from 'vitest';
import { folioCollab } from './collab-sync';

const MAC = /Mac|iP(hone|[oa]d)/.test(navigator.platform);

interface Peer {
  view: EditorView;
  ytext: Y.Text;
  undoManager: Y.UndoManager;
  text(): string;
  sel(): { anchor: number; head: number };
  select(anchor: number, head?: number): void;
  /** Type a string at the cursor the way input does: one transaction. */
  type(insert: string): void;
}

const views: EditorView[] = [];
const docs: Y.Doc[] = [];

function peer(ydoc: Y.Doc, initial: string, captureTimeout: number): Peer {
  docs.push(ydoc);
  const ytext = ydoc.getText('content');
  const undoManager = new Y.UndoManager(ytext, { captureTimeout });
  const view = new EditorView({
    state: EditorState.create({
      doc: initial,
      extensions: [keymap.of(undoKeymap), folioCollab(ytext, new Awareness(ydoc), { undoManager })],
      selection: EditorSelection.single(0),
    }),
    parent: document.body,
  });
  views.push(view);
  return {
    view,
    ytext,
    undoManager,
    text: () => view.state.doc.toString(),
    sel: () => ({ anchor: view.state.selection.main.anchor, head: view.state.selection.main.head }),
    select: (anchor, head = anchor) => view.dispatch({ selection: EditorSelection.single(anchor, head) }),
    type(insert) {
      const { from, to } = view.state.selection.main;
      view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length } });
    },
  };
}

function single(initial: string, captureTimeout = 0): Peer {
  const doc = new Y.Doc();
  doc.getText('content').insert(0, initial);
  return peer(doc, initial, captureTimeout);
}

/** Two peers over one document, linked by a synchronous relay. */
function pair(initial: string, captureTimeout = 0): { a: Peer; b: Peer } {
  const docA = new Y.Doc();
  docA.getText('content').insert(0, initial);
  const docB = new Y.Doc();
  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
  docA.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'relay') Y.applyUpdate(docB, update, 'relay');
  });
  docB.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'relay') Y.applyUpdate(docA, update, 'relay');
  });
  return { a: peer(docA, initial, captureTimeout), b: peer(docB, initial, captureTimeout) };
}

function press(view: EditorView, init: KeyboardEventInit): void {
  view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
}
const mod = (): KeyboardEventInit => (MAC ? { metaKey: true } : { ctrlKey: true });
const undo = (p: Peer) => press(p.view, { key: 'z', code: 'KeyZ', ...mod() });
const redo = (p: Peer) => press(p.view, { key: 'Z', code: 'KeyZ', keyCode: 90, shiftKey: true, ...mod() });
const redoY = (p: Peer) => press(p.view, { key: 'y', code: 'KeyY', ...mod() });

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  for (const doc of docs.splice(0)) doc.destroy();
  document.body.replaceChildren();
});

describe('undo restores the selection', () => {
  it('puts a cursor back where it was before the edit, from wherever it moved', () => {
    const p = single('hello world');
    p.select(5);
    p.type(' big'); // 'hello big world', cursor at 9
    p.select(0);
    undo(p);
    expect(p.text()).toBe('hello world');
    expect(p.sel()).toEqual({ anchor: 5, head: 5 });
  });

  it('puts a replaced range back as the same range', () => {
    const p = single('hello world');
    p.select(6, 11);
    p.type('there'); // 'hello there'
    p.select(0);
    undo(p);
    expect(p.text()).toBe('hello world');
    expect(p.sel()).toEqual({ anchor: 6, head: 11 });
  });

  it('keeps a backwards range backwards', () => {
    const p = single('hello world');
    p.select(11, 6);
    p.type('x');
    undo(p);
    expect(p.sel()).toEqual({ anchor: 11, head: 6 });
  });

  it('restores the selection of each step in turn, newest first', () => {
    const p = single('abcdef');
    p.select(1);
    p.type('X'); // aXbcdef
    p.select(6);
    p.type('Y'); // aXbcdeYf
    expect(p.text()).toBe('aXbcdeYf');
    undo(p);
    expect(p.text()).toBe('aXbcdef');
    expect(p.sel().head).toBe(6);
    undo(p);
    expect(p.text()).toBe('abcdef');
    expect(p.sel().head).toBe(1);
  });

  // Cmd-Y is not bound on macOS (as upstream); this relies on jsdom's non-Mac platform.
  it('redo brings the text back; Mod-y is redo too', () => {
    const p = single('hello world');
    p.select(5);
    p.type(' big');
    undo(p);
    expect(p.text()).toBe('hello world');
    redo(p);
    expect(p.text()).toBe('hello big world');
    undo(p);
    expect(p.text()).toBe('hello world');
    redoY(p);
    expect(p.text()).toBe('hello big world');
  });

  it('does nothing, and does not throw, when there is nothing to undo or redo', () => {
    const p = single('hello');
    p.select(2);
    undo(p);
    redo(p);
    expect(p.text()).toBe('hello');
    expect(p.sel()).toEqual({ anchor: 2, head: 2 });
  });

  it('claims the key even when the stacks are empty', () => {
    const p = single('hello');
    const event = new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ...mod(), bubbles: true, cancelable: true });
    p.view.contentDOM.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("answers the browser's own historyUndo / historyRedo input events", () => {
    const p = single('hello');
    p.select(5);
    p.type('!');
    const fire = (inputType: string) => {
      const event = new Event('beforeinput', { bubbles: true, cancelable: true });
      Object.assign(event, { inputType });
      p.view.contentDOM.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(fire('historyUndo')).toBe(true);
    expect(p.text()).toBe('hello');
    expect(fire('historyRedo')).toBe(true);
    expect(p.text()).toBe('hello!');
  });
});

describe("undo with a collaborator's edit around it", () => {
  it("removes only my characters; the other peer's stay and both documents agree", () => {
    const { a, b } = pair('hello world');
    a.select(11);
    a.type('!'); // mine
    b.select(0);
    b.type('>> '); // theirs, elsewhere
    expect(a.text()).toBe('>> hello world!');
    undo(a);
    expect(a.text()).toBe('>> hello world');
    expect(b.text()).toBe(a.text());
  });

  it('the remote edit is not something I can undo', () => {
    const { a, b } = pair('hello world');
    b.select(0);
    b.type('>> ');
    undo(a);
    expect(a.text()).toBe('>> hello world');
    expect(b.text()).toBe('>> hello world');
    expect(a.undoManager.undoStack.length).toBe(0);
  });

  it('puts my cursor back at the same place in the text, shifted by what they added before it', () => {
    const { a, b } = pair('hello world');
    a.select(5);
    a.type(' big'); // 'hello big world'
    b.select(0);
    b.type('>> '); // '>> hello big world'
    a.select(0);
    undo(a);
    expect(a.text()).toBe('>> hello world');
    expect(a.sel()).toEqual({ anchor: 8, head: 8 });
  });

  it('puts a range back around the same words when the other peer typed before it', () => {
    const { a, b } = pair('one two three');
    a.select(4, 7);
    a.type('2');
    b.select(0);
    b.type('zero ');
    a.select(0);
    undo(a);
    expect(a.text()).toBe('zero one two three');
    expect(a.sel()).toEqual({ anchor: 9, head: 12 });
  });

  it('redo after a remote edit brings my text back in the right place', () => {
    const { a, b } = pair('hello world');
    a.select(11);
    a.type('!');
    undo(a);
    b.select(0);
    b.type('>> ');
    redo(a);
    expect(a.text()).toBe('>> hello world!');
    expect(b.text()).toBe(a.text());
  });

  it('undo, a remote edit, redo, undo again: only my text comes and goes', () => {
    const { a, b } = pair('hello world');
    a.select(5);
    a.type(',');
    undo(a);
    b.select(11);
    b.type('?');
    redo(a);
    expect(a.text()).toBe('hello, world?');
    undo(a);
    expect(a.text()).toBe('hello world?');
    expect(b.text()).toBe(a.text());
  });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Yjs reads the clock through a reference it took at import time, so fake
// timers cannot move it: these tests wait for real, on a short window.
describe('capture grouping', () => {
  it('edits within the capture window are one undo step', () => {
    const p = single('', 5_000);
    p.type('a');
    p.type('b');
    p.type('c');
    expect(p.text()).toBe('abc');
    expect(p.undoManager.undoStack.length).toBe(1);
    undo(p);
    expect(p.text()).toBe('');
  });

  it('an edit after the window is its own step', async () => {
    const p = single('', 40);
    p.type('a');
    p.type('b');
    await sleep(80);
    p.type('c');
    expect(p.undoManager.undoStack.length).toBe(2);
    undo(p);
    expect(p.text()).toBe('ab');
    undo(p);
    expect(p.text()).toBe('');
  });

  it('a grouped step restores the selection from before its FIRST edit', () => {
    const p = single('xyz', 5_000);
    p.select(1);
    p.type('a');
    p.type('b');
    p.select(3);
    undo(p);
    expect(p.text()).toBe('xyz');
    expect(p.sel().head).toBe(1);
  });

  it('with captureTimeout 0 every transaction is its own step', () => {
    const p = single('', 0);
    p.type('a');
    p.type('b');
    expect(p.undoManager.undoStack.length).toBe(2);
  });
});
