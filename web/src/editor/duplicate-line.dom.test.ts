// @vitest-environment jsdom
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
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

/** Mod-d as the platform spells it (Cmd on a Mac, Ctrl elsewhere), fired at the content like a real key press. */
const modD = (view: EditorView) => {
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const event = new KeyboardEvent('keydown', { key: 'd', code: 'KeyD', keyCode: 68, metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true });
  view.contentDOM.dispatchEvent(event);
  return event;
};

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

describe('Mod-d', () => {
  it('duplicates the caret line', () => {
    const view = mount('one\ntwo', 1);
    expect(modD(view).defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe('one\none\ntwo');
  });

  it('duplicates every line a selection touches', () => {
    const view = mount('a\nb\nc', 0, 3);
    modD(view);
    expect(view.state.doc.toString()).toBe('a\nb\na\nb\nc');
  });

  it('duplicates a triple-clicked line (selection includes its line break)', () => {
    const view = mount('one\ntwo\nthree', 4, 8);
    modD(view);
    expect(view.state.doc.toString()).toBe('one\ntwo\ntwo\nthree');
  });
});
