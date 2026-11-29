// @vitest-environment jsdom
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { doubleClickRange } from './dblclick-select';
import { markdownEditorExtensions } from './markdown-setup';

const views: EditorView[] = [];

function mount(doc: string, anchor = 0, head = anchor): EditorView {
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [markdownEditorExtensions()], selection: EditorSelection.single(anchor, head) }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const at = (view: EditorView, needle: string, offset = 2) => view.state.doc.toString().indexOf(needle) + offset;
const text = (view: EditorView, range: { from: number; to: number } | null) =>
  range ? view.state.sliceDoc(range.from, range.to) : null;

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

describe('double-click on addresses', () => {
  const doc = 'mail helpdesk@varus.ua or https://example.com/a/b?x=1 or [the label](http://x.y) plain words';

  it('selects a whole e-mail address', () => {
    const view = mount(doc);
    expect(text(view, doubleClickRange(view, at(view, 'varus')))).toBe('helpdesk@varus.ua');
  });

  it('selects a whole bare URL', () => {
    const view = mount(doc);
    expect(text(view, doubleClickRange(view, at(view, 'example')))).toBe('https://example.com/a/b?x=1');
  });

  it('selects the whole label of a link', () => {
    const view = mount(doc);
    expect(text(view, doubleClickRange(view, at(view, 'label')))).toBe('the label');
  });

  it('selects the visible text of a wiki-link: the page name, or the alias when there is one', () => {
    const view = mount('see [[Project Plan]] and [[Meeting notes|the notes]] end');
    expect(text(view, doubleClickRange(view, at(view, 'Plan')))).toBe('Project Plan');
    expect(text(view, doubleClickRange(view, at(view, 'the notes')))).toBe('the notes');
  });

  it('leaves ordinary words to the default selection', () => {
    const view = mount(doc);
    expect(doubleClickRange(view, at(view, 'plain'))).toBeNull();
  });
});
