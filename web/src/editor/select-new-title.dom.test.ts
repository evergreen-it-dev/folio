// @vitest-environment jsdom
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { markdownEditorExtensions } from './markdown-setup';
import { livePreview, livePreviewConfig } from './live-preview';
import { protectPageTitle, selectNewPageTitle } from './protected-title';

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

function mount(doc: string, live: boolean): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [markdownEditorExtensions(), livePreview, protectPageTitle(), livePreviewConfig(live, { space: 'docs', pagePath: 'a.md', pageId: 'P1' })],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const type = (view: EditorView, text: string) => {
  const { from, to } = view.state.selection.main;
  view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, userEvent: 'input.type' });
};

describe.each([
  ['Source', false],
  ['Live edit', true],
])('a new page in %s', (_name, live) => {
  it('selects the placeholder title after the marker, never in front of it, and takes focus', () => {
    const view = mount('# New page\n', live);
    expect(selectNewPageTitle(view)).toBe(true);
    const { from, to } = view.state.selection.main;
    expect(view.state.sliceDoc(from, to)).toBe('New page');
    expect(from).toBe(2);
    expect(view.hasFocus).toBe(true);
  });

  it('typing replaces the title and keeps one marker', () => {
    const view = mount('# New page\n', live);
    selectNewPageTitle(view);
    type(view, 'H');
    type(view, 'ello');
    expect(view.state.doc.toString()).toBe('# Hello\n');
  });

  it('keeps the body under the title', () => {
    const view = mount('# New page\n\nBody text\n', live);
    selectNewPageTitle(view);
    type(view, 'Hello');
    expect(view.state.doc.toString()).toBe('# Hello\n\nBody text\n');
  });

  it('waits for the document: nothing is selected while the first line is not a heading', () => {
    const view = mount('', live);
    expect(selectNewPageTitle(view)).toBe(false);
    expect(view.state.selection.main.empty).toBe(true);
  });

  it('a bare marker gets the caret after it', () => {
    const view = mount('# \n', live);
    expect(selectNewPageTitle(view)).toBe(true);
    expect(view.state.selection.main.head).toBe(2);
  });
});
