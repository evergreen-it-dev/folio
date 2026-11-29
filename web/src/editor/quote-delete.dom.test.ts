// @vitest-environment jsdom
/**
 * Delete at the end of a quoted line (callout title, callout body, toggle, plain
 * quote) joins the next line of the same quote without its hidden `> `, which
 * the plain join used to leave in the text as a visible `>`.
 */
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function deleteAt(doc: string, pos: number, live = true, key = 'Delete'): string {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(live, { space: 'eng', pagePath: 'a.md', pageId: 'P1' })],
      selection: EditorSelection.single(pos),
    }),
    parent: document.body,
  });
  views.push(view);
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  return view.state.doc.toString();
}

const endOf = (doc: string, text: string) => doc.indexOf(text) + text.length;

describe('Delete at the end of a quoted line', () => {
  it('joins the next body line without its marker', () => {
    const doc = '> [!NOTE] Title\n> Body line.\n> Second.\n';
    expect(deleteAt(doc, endOf(doc, 'Body line.'))).toBe('> [!NOTE] Title\n> Body line.Second.\n');
  });

  it('joins the first body line into a title without a stray `>`', () => {
    const doc = '> [!NOTE] Title\n> Body.\n';
    expect(deleteAt(doc, endOf(doc, 'Title'))).toBe('> [!NOTE] TitleBody.\n');
  });

  it('keeps an untitled callout a callout: the joined text comes with a space', () => {
    const doc = '> [!NOTE]\n> Body.\n';
    expect(deleteAt(doc, endOf(doc, '[!NOTE]'))).toBe('> [!NOTE] Body.\n');
  });

  it('works for a plain quote and a toggle', () => {
    expect(deleteAt('> one\n> two\n', 5)).toBe('> onetwo\n');
    const toggle = '> [!toggle]+ T\n> Para.\n';
    expect(deleteAt(toggle, endOf(toggle, 'T'))).toBe('> [!toggle]+ TPara.\n');
  });

  it('leaves a nested quote level and source mode alone', () => {
    expect(deleteAt('> one\n> > two\n', 5)).toBe('> one> > two\n');
    expect(deleteAt('> one\n> two\n', 5, false)).toBe('> one> two\n');
  });

describe('Backspace under an untitled callout marker', () => {
  it('joins the line as the title with the separating space', () => {
    // After a first Backspace stripped the `> ` from the body line.
    const doc = '> [!NOTE]\nBody line.\n> Second.\n';
    expect(deleteAt(doc, doc.indexOf('Body'), true, 'Backspace')).toBe('> [!NOTE] Body line.\n> Second.\n');
  });
});

describe('an IME composition right after an untitled marker', () => {
  it('starts after the separating space', () => {
    const doc = '> [!NOTE]\n> Body.\n';
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' })],
        selection: EditorSelection.single(9),
      }),
      parent: document.body,
    });
    views.push(view);
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    view.contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    expect(view.state.doc.toString()).toBe('> [!NOTE] \n> Body.\n');
    expect(view.state.selection.main.head).toBe(10);
  });
});
});
