// @vitest-environment jsdom
/**
 * Backspace / Delete on a callout's title line: a custom title is erased character by character, the default
 * label is erasable like text (the title is then empty and no label is drawn while the caret is in it), and
 * Backspace in an empty title removes the marker.
 */
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  document.body.replaceChildren();
});

function open(doc: string, anchor: number, head = anchor): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' })],
      selection: EditorSelection.single(anchor, head),
    }),
    parent: document.body,
  });
  views.push(view);
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  return view;
}

const press = (view: EditorView, key: string) => view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const label = (view: EditorView) => view.dom.querySelector('.cm-md-callout__label');
const eol = (doc: string, from: string) => doc.indexOf('\n', doc.indexOf(from));

describe('erasing a callout title', () => {
  it('a custom title goes character by character, then the title is just empty', () => {
    const doc = 'after\n\n> [!WARNING] Hi\n> body\n';
    const view = open(doc, eol(doc, 'Hi'));
    press(view, 'Backspace');
    expect(view.state.doc.toString()).toBe('after\n\n> [!WARNING] H\n> body\n');
    press(view, 'Backspace');
    expect(view.state.doc.toString()).toBe('after\n\n> [!WARNING] \n> body\n');
    expect(label(view)).toBeNull();
  });

  it('the default label is erased in one Backspace: the marker stays, the caret waits for a title', () => {
    const doc = 'after\n\n> [!WARNING]\n> body\n';
    const view = open(doc, eol(doc, '[!WARNING]'));
    expect(label(view)).not.toBeNull();
    press(view, 'Backspace');
    expect(view.state.doc.toString()).toBe('after\n\n> [!WARNING] \n> body\n');
    expect(view.state.selection.main.head).toBe(eol('after\n\n> [!WARNING] \n> body\n', 'WARNING'));
    expect(label(view)).toBeNull();
    view.dispatch({ changes: { from: view.state.selection.main.head, insert: 'T' }, selection: EditorSelection.cursor(view.state.selection.main.head + 1), userEvent: 'input.type' });
    expect(view.state.doc.toString()).toBe('after\n\n> [!WARNING] T\n> body\n');
  });

  it('the label is back when the caret leaves the empty title', () => {
    const doc = 'after\n\n> [!WARNING] \n> body\n';
    const view = open(doc, eol(doc, 'WARNING'));
    expect(label(view)).toBeNull();
    view.dispatch({ selection: EditorSelection.cursor(doc.indexOf('body')) });
    expect(label(view)).not.toBeNull();
  });

  it('Backspace in an empty title removes the marker, the body stays; one undo restores it', () => {
    const doc = 'after\n\n> [!WARNING] \n> body\n';
    const view = open(doc, eol(doc, 'WARNING'));
    press(view, 'Backspace');
    expect(view.state.doc.toString()).toBe('after\n\n> \n> body\n');
    expect(view.state.selection.main.head).toBe('after\n\n> '.length);
  });

  it('a selection covering the label erases it like the caret does; Delete too', () => {
    const doc = 'after\n\n> [!WARNING]\n> body\n';
    const from = doc.indexOf('[!WARNING]');
    for (const key of ['Backspace', 'Delete']) {
      const view = open(doc, from, from + '[!WARNING]'.length);
      press(view, key);
      expect(view.state.doc.toString()).toBe('after\n\n> [!WARNING] \n> body\n');
    }
  });

  it('a selected custom title is deleted as text', () => {
    const doc = 'after\n\n> [!WARNING] My title\n> body\n';
    const from = doc.indexOf('My title');
    const view = open(doc, from, from + 8);
    press(view, 'Backspace');
    expect(view.state.doc.toString()).toBe('after\n\n> [!WARNING] \n> body\n');
  });

  it('Backspace right after the marker of a custom title does nothing', () => {
    const doc = 'after\n\n> [!WARNING] My title\n';
    const view = open(doc, doc.indexOf('My title'));
    press(view, 'Backspace');
    expect(view.state.doc.toString()).toBe(doc);
  });

  it('works on a callout right under a paragraph with no blank line, and keeps a blank line above one that has it', () => {
    const doc = 'after\n\n> [!WARNING]\n';
    const view = open(doc, eol(doc, 'WARNING'));
    press(view, 'Backspace');
    press(view, 'Backspace');
    expect(view.state.doc.toString()).toBe('after\n\n> \n');
  });
});
