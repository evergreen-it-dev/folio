// @vitest-environment jsdom
/**
 * (The key-by-key regression itself needs the browser: see harness scenario typing-complete-construct-key-by-key.)
 * Typing a construct key by key, with closeBrackets active: the caret must stay
 * where the user is typing even when the half-typed construct becomes complete
 * (and therefore folded) after a keystroke. `==word=={.green}` used to come out
 * as `==word=={.g}reen}`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';

const views: EditorView[] = [];

function mount(doc: string, pos: number): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        markdownEditorExtensions(),
        livePreview,
        livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' }),
      ],
      selection: EditorSelection.single(pos),
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

/** One keystroke the way CodeMirror handles it: input handlers first (closeBrackets), plain insert otherwise. */
function type(view: EditorView, text: string) {
  for (const ch of text) {
    const { from, to } = view.state.selection.main;
    const insert = () => view.state.update({ changes: { from, to, insert: ch }, selection: { anchor: from + 1 }, userEvent: 'input.type' });
    const handled = view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, ch, insert));
    if (!handled) view.dispatch(insert());
  }
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

describe('a construct stays source while the caret is strictly inside it, and folds once it leaves', () => {
  it('highlight attribute', () => {
    const view = mount('==word==', 8);
    type(view, '{.g');
    expect(view.state.doc.toString()).toBe('==word=={.g}');
    expect(view.contentDOM.textContent).toContain('{.g}');
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    expect(view.contentDOM.textContent).not.toContain('{.g}');
  });
});
