// @vitest-environment jsdom
/**
 * The adapter keeps each table's position (editor-cleanup plan, stage 4, step 8):
 * `TableHost.positionOf(wrap)` answers from a record carried through changes,
 * not from `posAtDOM`. Two peers over Y.Docs, as in `table-collab.dom.test.ts`.
 */
import { Compartment, EditorSelection, EditorState, type Extension } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorView, ViewPlugin, keymap } from '@codemirror/view';
import { undo, undoKeymap, redo } from '../collab/undo';
import { folioCollab } from '../collab-sync';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { afterEach, describe, expect, it } from 'vitest';
import { tableRangeAt } from '../live-decorations';
import { livePreview, livePreviewConfig } from '../live-preview';
import { markdownEditorExtensions } from '../markdown-setup';
import { cmTableHost } from './cm/cm-host';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const CONTEXT = { space: 'eng', pagePath: 'a.md', pageId: 'P1' };
const TABLE = ['| h0 | h1 |', '| --- | --- |', '| a0 | a1 |'].join('\n');
const OTHER = ['| x0 | x1 |', '| --- | --- |', '| y0 | y1 |'].join('\n');
const DOC = ['# page', '', TABLE, '', 'tail', ''].join('\n');

const views: EditorView[] = [];
const docs: Y.Doc[] = [];

function peer(ydoc: Y.Doc, initial: string, extra: Extension[] = []): EditorView {
  docs.push(ydoc);
  const ytext = ydoc.getText('content');
  const undoManager = new Y.UndoManager(ytext, { captureTimeout: 0 });
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const view = new EditorView({
    state: EditorState.create({
      doc: initial,
      extensions: [
        markdownEditorExtensions(),
        livePreview,
        new Compartment().of(livePreviewConfig(true, CONTEXT)),
        keymap.of(undoKeymap),
        folioCollab(ytext, new Awareness(ydoc), { undoManager }),
        ...extra,
      ],
      selection: EditorSelection.single(0),
    }),
    parent,
  });
  views.push(view);
  return view;
}

function pair(initial = DOC): { a: EditorView; b: EditorView } {
  const docA = new Y.Doc();
  docA.getText('content').insert(0, initial);
  const docB = new Y.Doc();
  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
  docA.on('update', (u: Uint8Array, origin: unknown) => {
    if (origin !== 'relay') queueMicrotask(() => Y.applyUpdate(docB, u, 'relay'));
  });
  docB.on('update', (u: Uint8Array, origin: unknown) => {
    if (origin !== 'relay') queueMicrotask(() => Y.applyUpdate(docA, u, 'relay'));
  });
  return { a: peer(docA, initial), b: peer(docB, initial) };
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  for (const doc of docs.splice(0)) doc.destroy();
  document.body.replaceChildren();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

const wraps = (view: EditorView) => cmTableHost(view).widgets();

/** Where each table in the document starts, by the syntax tree. */
function tableStarts(view: EditorView): number[] {
  const tree = ensureSyntaxTree(view.state, view.state.doc.length, 5000)!;
  const text = view.state.doc.toString();
  const starts: number[] = [];
  for (let at = text.indexOf('\n| '); at !== -1; at = text.indexOf('\n| ', at + 1)) {
    const range = tableRangeAt(view.state.doc, tree, at + 1);
    if (range && !starts.includes(range.from)) starts.push(range.from);
  }
  return starts;
}

/** Every mounted widget answers what the tree says and what CodeMirror itself says while idle. */
function expectPositions(view: EditorView): void {
  const starts = tableStarts(view);
  const mounted = wraps(view);
  expect(mounted).toHaveLength(starts.length);
  mounted.forEach((wrap, index) => {
    const at = cmTableHost(view).positionOf(wrap);
    expect(at).toBe(starts[index]);
    expect(at).toBe(view.posAtDOM(wrap));
  });
}

describe('table position kept by the adapter', () => {
  it('starts right, and stays right when text is typed above it locally', () => {
    const { a } = pair();
    expectPositions(a);
    a.dispatch({ changes: { from: 0, insert: 'intro line\n\n' } });
    expectPositions(a);
    a.dispatch({ changes: { from: 3, insert: 'xyz' } });
    expectPositions(a);
  });

  it('stays right when a collaborator types above it', async () => {
    const { a, b } = pair();
    const before = cmTableHost(a).positionOf(wraps(a)[0]!);
    b.dispatch({ changes: { from: 0, insert: 'from the other side\n\n' } });
    await settle();
    expect(a.state.doc.toString()).toContain('from the other side');
    expectPositions(a);
    expect(cmTableHost(a).positionOf(wraps(a)[0]!)).toBe(before + 'from the other side\n\n'.length);
  });

  it('follows the table when another table is inserted above it', async () => {
    const { a, b } = pair();
    b.dispatch({ changes: { from: 8, insert: `${OTHER}\n\n` } });
    await settle();
    expect(wraps(a)).toHaveLength(2);
    expectPositions(a);
    // Our table is the second one now, and its element says where it starts.
    expect(cmTableHost(a).positionOf(wraps(a)[1]!)).toBe(`# page\n\n${OTHER}\n\n`.length);
  });

  it('follows the table when an identical table is inserted above it', async () => {
    const { a, b } = pair();
    b.dispatch({ changes: { from: 8, insert: `${TABLE}\n\n` } });
    await settle();
    expect(wraps(a)).toHaveLength(2);
    expectPositions(a);
    expect(cmTableHost(a).positionOf(wraps(a)[1]!)).toBe(tableStarts(a)[1]);
  });

  it('is right after the widget DOM is reused for a changed table', async () => {
    const { a, b } = pair();
    const dom = wraps(a)[0]!;
    // One transaction: text above AND a cell of the table changes, so CodeMirror
    // takes the `updateDOM` path on the same element.
    const text = b.state.doc.toString();
    const cellAt = text.indexOf('a1');
    b.dispatch({ changes: [{ from: 0, insert: 'moved\n\n' }, { from: cellAt, to: cellAt + 2, insert: 'zz' }] });
    await settle();
    expect(wraps(a)[0]).toBe(dom);
    expect(dom.textContent).toContain('zz');
    expectPositions(a);
  });

  it('is right when the reused DOM ends up on a table the mapped position would not give', () => {
    const { a } = pair();
    const dom = wraps(a)[0]!;
    // Rewrite the table's first line (the replaced range starts at the table's
    // `from`, where a plain mapping would drift) and put text above it too.
    const from = tableStarts(a)[0]!;
    a.dispatch({
      changes: [
        { from: 0, insert: 'above\n\n' },
        { from, to: from + '| h0 | h1 |'.length, insert: '| H0 | H1 |' },
      ],
    });
    expect(wraps(a)[0]).toBe(dom);
    expectPositions(a);
  });

  it('answers mid-update, where posAtDOM cannot, with the position after the change', () => {
    const seen: number[] = [];
    // Plugins listed after livePreview update after the position plugin and
    // before the document view is touched: the moment `updateDOM` runs in.
    const probe = ViewPlugin.fromClass(
      class {
        update(update: { view: EditorView; docChanged: boolean }) {
          if (!update.docChanged) return;
          for (const wrap of cmTableHost(update.view).widgets()) seen.push(cmTableHost(update.view).positionOf(wrap));
        }
      },
    );
    const doc = new Y.Doc();
    doc.getText('content').insert(0, DOC);
    const view = peer(doc, DOC, [probe]);
    const before = cmTableHost(view).positionOf(wraps(view)[0]!);
    view.dispatch({ changes: { from: 0, insert: 'above\n\n' } });
    expect(seen).toEqual([before + 'above\n\n'.length]);
  });
});
