// @vitest-environment jsdom
/**
 * A selection that crosses a block widget or covers it whole keeps the widget
 * (owner, 29.11.2026: a drag from the paragraph above down through a table
 * flipped it to pipes, `| --- |` and the `[//]: # (folio-table: …)` line).
 * Only a caret, or a selection entirely inside the block's markdown, opens it.
 */
import { forceParsing } from '@codemirror/language';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { revealsBlock } from './live-decorations';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';

const TABLE = '[//]: # (folio-table: w=1:130px)\n\n| a | b |\n| --- | --- |\n| 1 | 2 |';
const DOC = `# T\n\nAbove the table.\n\n${TABLE}\n\nBelow.\n`;
const from = DOC.indexOf(TABLE);
const to = from + TABLE.length;

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function mount(): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc: DOC,
      extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' })],
      selection: EditorSelection.single(0),
    }),
    parent: document.body,
  });
  views.push(view);
  forceParsing(view, view.state.doc.length, 1000);
  return view;
}

function folded(view: EditorView): boolean {
  // Under load CodeMirror may defer parsing until the next frame.
  forceParsing(view, view.state.doc.length, 1000);
  return view.dom.querySelector('.cm-md-table-widget') !== null;
}
const select = (view: EditorView, anchor: number, head: number) => view.dispatch({ selection: EditorSelection.single(anchor, head) });

describe('a selection over a table', () => {
  it('crossing it from the paragraph above keeps the grid', () => {
    const view = mount();
    select(view, DOC.indexOf('Above') + 3, from + TABLE.indexOf('| 1'));
    expect(folded(view)).toBe(true);
    expect(view.contentDOM.textContent).not.toContain('folio-table');
  });

  it('covering it whole (Cmd+A, a shift-click below) keeps the grid', () => {
    const view = mount();
    select(view, from, to);
    expect(folded(view)).toBe(true);
    select(view, 0, DOC.length);
    expect(folded(view)).toBe(true);
    select(view, DOC.indexOf('Above'), DOC.indexOf('Below') + 2);
    expect(folded(view)).toBe(true);
  });

  it('a caret in it or a selection entirely inside it still shows the markdown', () => {
    const view = mount();
    select(view, from + 2, from + 2);
    expect(folded(view)).toBe(false);
    select(view, from + TABLE.indexOf('| a'), from + TABLE.indexOf('| 1'));
    expect(folded(view)).toBe(false);
  });
});

describe('revealsBlock', () => {
  it('opens on a caret touching the block or a range inside it, never on a crossing range', () => {
    expect(revealsBlock([{ from: 5, to: 5 }], 5, 10)).toBe(true);
    expect(revealsBlock([{ from: 10, to: 10 }], 5, 10)).toBe(true);
    expect(revealsBlock([{ from: 5, to: 10 }], 5, 10)).toBe(false);
    expect(revealsBlock([{ from: 6, to: 9 }], 5, 10)).toBe(true);
    expect(revealsBlock([{ from: 2, to: 7 }], 5, 10)).toBe(false);
    expect(revealsBlock([{ from: 0, to: 20 }], 5, 10)).toBe(false);
    expect(revealsBlock([{ from: 11, to: 11 }], 5, 10)).toBe(false);
  });
});

describe('editing over a selection that crosses a table', () => {
  const type = (view: EditorView, text: string, userEvent = 'input.type') => view.dispatch({ ...view.state.replaceSelection(text), userEvent });

  it.each(['delete.backward', 'delete.forward', 'delete.cut', 'input.paste', 'input.type'])(
    '%s preserves the table when the selection only touches its edge',
    (event) => {
      const insert = event.startsWith('input') ? 'X' : '';
      const before = mount();
      select(before, DOC.indexOf('the table.'), from);
      type(before, insert, event);
      expect(before.state.doc.toString()).toBe(`# T\n\nAbove ${insert}\n\n${TABLE}\n\nBelow.\n`);
      expect(folded(before)).toBe(true);
      const after = mount();
      select(after, DOC.indexOf('Below') + 2, to);
      type(after, insert, event);
      expect(after.state.doc.toString()).toBe(`# T\n\nAbove the table.\n\n${TABLE}\n\n${insert}low.\n`);
      expect(folded(after)).toBe(true);
    },
  );

  it('Shift+Arrow selects one character in source mode', () => {
    const view = mount();
    select(view, from + 2, from + 2);
    view.dispatch({ selection: EditorSelection.single(from + 2, from + 3), userEvent: 'select' });
    expect(view.state.selection.main.to).toBe(from + 3);
    expect(folded(view)).toBe(false);
  });

  it('typing from the paragraph into the table takes the whole table, never half of it', () => {
    const view = mount();
    select(view, DOC.indexOf('the table.'), from + TABLE.indexOf('| 1'));
    type(view, 'x');
    expect(view.state.doc.toString()).toBe('# T\n\nAbove x\n\nBelow.\n');
    expect(view.state.selection.main.head).toBe('# T\n\nAbove x'.length);
  });

  it('Backspace from inside the table down into the paragraph below removes the table whole', () => {
    const view = mount();
    select(view, from + TABLE.indexOf('| 1') + 2, DOC.indexOf('Below') + 2);
    type(view, '', 'delete.backward');
    expect(view.state.doc.toString()).toBe('# T\n\nAbove the table.\n\nlow.\n');
  });

  it('a selection inside the revealed markdown, or a cut, edits exactly what is selected', () => {
    const view = mount();
    const cell = from + TABLE.indexOf('| 1') + 2;
    select(view, cell, cell + 1);
    type(view, 'z');
    expect(view.state.doc.toString()).toContain('| z | 2 |');
    const cut = mount();
    select(cut, DOC.indexOf('the table.'), from + TABLE.indexOf('| 1'));
    type(cut, '', 'delete.cut');
    expect(cut.state.doc.toString()).toContain('| 1 | 2 |');
  });
});
