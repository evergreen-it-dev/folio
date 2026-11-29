// @vitest-environment jsdom
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { blockItemById, runBlockCommand } from './block-commands';
import { orderedRunStart, restyleListEdit, startNumberEdit } from './list-run';

const views: EditorView[] = [];

function mount(doc: string, anchor: number, head = anchor): EditorView {
  const view = new EditorView({
    state: EditorState.create({ doc, selection: EditorSelection.single(anchor, head) }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const run = (view: EditorView, id: string) => {
  runBlockCommand(view, blockItemById(id)!);
  return view.state.doc.toString();
};

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

describe('switching the list type', () => {
  it('converts the whole bullet run to numbers from a caret in one item, and back', () => {
    const view = mount('- Due date\n- Hard deadline\n- Scope\n', 14);
    expect(run(view, 'ordered')).toBe('1. Due date\n2. Hard deadline\n3. Scope\n');
    expect(run(view, 'list')).toBe('- Due date\n- Hard deadline\n- Scope\n');
    expect(run(view, 'task')).toBe('- [ ] Due date\n- [ ] Hard deadline\n- [ ] Scope\n');
  });

  it('leaves nested children and other lists alone', () => {
    const view = mount('- a\n  - child\n  - child 2\n- b\n\n- other\n', 0);
    expect(run(view, 'ordered')).toBe('1. a\n  - child\n  - child 2\n2. b\n\n- other\n');
  });

  it('numbers a selection of plain lines consecutively', () => {
    const doc = 'one\ntwo\nthree';
    const view = mount(doc, 0, 7);
    expect(run(view, 'ordered')).toBe('1. one\n2. two\nthree');
  });

  it('numbers selected bullet items 1. and 2.', () => {
    const view = mount('- a\n- b\n- c', 0, 7);
    expect(run(view, 'ordered')).toBe('1. a\n2. b\n- c');
  });

  it('continues the ordered run just above', () => {
    const view = mount('1. a\n2. b\nplain', 9, 13);
    expect(run(view, 'ordered')).toBe('1. a\n2. b\n3. plain');
  });
});

describe('start number', () => {
  it('rewrites the run from the chosen number, same level only', () => {
    const view = mount('1. a\n   - x\n2. b\n3. c\n', 0);
    const doc = view.state.doc;
    expect(orderedRunStart(doc, 1)).toBe(1);
    view.dispatch({ changes: startNumberEdit(doc, 3, 5) });
    expect(view.state.doc.toString()).toBe('5. a\n   - x\n6. b\n7. c\n');
  });
  it('separates a run from the paragraph above when it no longer starts at 1', () => {
    const doc = 'Intro:\n1. a\n2. b\n';
    const view = mount(doc, 0);
    view.dispatch({ changes: startNumberEdit(view.state.doc, 2, 3) });
    expect(view.state.doc.toString()).toBe('Intro:\n\n3. a\n4. b\n');
  });

  it('keeps the blank line inside a blockquote', () => {
    const doc = '> Intro:\n> 1. a\n';
    const view = mount(doc, 0);
    view.dispatch({ changes: startNumberEdit(view.state.doc, 2, 3) });
    expect(view.state.doc.toString()).toBe('> Intro:\n>\n> 3. a\n');
  });

  it('adds nothing under a heading or when the run starts at 1', () => {
    expect(startNumberEdit(mount('# H\n1. a\n', 0).state.doc, 2, 3)).toHaveLength(1);
    expect(startNumberEdit(mount('Intro:\n3. a\n', 0).state.doc, 2, 1)).toHaveLength(1);
  });
  it('leaves blank lines in a selection unnumbered', () => {
    const doc = 'Intro.\n\nab\ncd\n';
    const changes = restyleListEdit(mount(doc, 0).state.doc, 7, doc.length - 1, 'ordered');
    const view = mount(doc, 0);
    view.dispatch({ changes });
    expect(view.state.doc.toString()).toBe('Intro.\n\n1. ab\n2. cd\n');
  });

  it('numbers lines that only look numbered under a paragraph from 1', () => {
    const doc = 'Intro:\n3. a\n4. b\n';
    const view = mount(doc, 0);
    view.dispatch({ changes: restyleListEdit(view.state.doc, 7, doc.length - 1, 'ordered') });
    expect(view.state.doc.toString()).toBe('Intro:\n1. a\n2. b\n');
  });

  it('keeps the start of a real list that begins at 3', () => {
    const doc = 'Intro:\n\n3. a\n4. b\n';
    const view = mount(doc, 0);
    expect(restyleListEdit(view.state.doc, 8, doc.length - 1, 'ordered')).toHaveLength(0);
  });
});
