// @vitest-environment jsdom
/**
 * A block inserted from inside a list item goes after the whole list, at
 * column 0 behind a blank line — never into the item as a continuation.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { blockItemById, runBlockCommand } from './block-commands';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';
import { slashMenu } from './slash-menu';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const views: EditorView[] = [];
function mount(doc: string, at: number): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        markdownEditorExtensions(),
        livePreview,
        livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' }),
      ],
      selection: EditorSelection.single(at),
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

const TREE = '::pagetree{depth=2}';
const item = (id: string) => blockItemById(id)!;

describe('a block run from a list item', () => {
  it('last item: the block lands after the list behind a blank line', () => {
    const doc = '- one\n- two';
    const view = mount(doc, doc.length);
    runBlockCommand(view, item('pagetree'));
    expect(view.state.doc.toString()).toBe(`- one\n- two\n\n${TREE}\n`);
  });

  it('renders as the page tree widget, not as item text', async () => {
    const doc = '- one\n- two';
    const view = mount(doc, doc.length);
    runBlockCommand(view, item('pagetree'));
    // The caret rests on the empty line under the directive; move it away so live mode renders the block.
    view.dispatch({ selection: EditorSelection.single(0) });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(view.dom.querySelector('.cm-md-pagetree')).toBeTruthy();
  });

  it('middle item: after the whole list, and a blank line before the text that follows', () => {
    const doc = '- one\n- two\n- three\n\nAfter';
    const view = mount(doc, 8);
    runBlockCommand(view, item('divider'));
    expect(view.state.doc.toString()).toBe(`- one\n- two\n- three\n\n---\n\n\nAfter`);
  });

  it('nested item: after the outer list, at column 0', () => {
    const doc = '- one\n  - nested';
    const view = mount(doc, doc.length);
    runBlockCommand(view, item('pagetree'));
    expect(view.state.doc.toString()).toBe(`- one\n  - nested\n\n${TREE}\n`);
  });

  it('ordered list and a callout behave the same', () => {
    const doc = '1. first\n2. second';
    const view = mount(doc, 3);
    runBlockCommand(view, item('note'));
    expect(view.state.doc.toString().startsWith('1. first\n2. second\n\n> [!NOTE]')).toBe(true);
  });

  it('empty item: the dangling marker is replaced by the block', () => {
    const doc = '- one\n- ';
    const view = mount(doc, doc.length);
    runBlockCommand(view, item('pagetree'));
    expect(view.state.doc.toString()).toBe(`- one\n\n${TREE}\n`);
  });

  it('plain paragraph: the block opens below it, after a blank line', () => {
    // Glued to the paragraph (`just text\n::pagetree…`) the directive was more of its text in Reading.
    const doc = 'just text';
    const view = mount(doc, doc.length);
    runBlockCommand(view, item('pagetree'));
    expect(view.state.doc.toString()).toBe(`just text\n\n${TREE}\n`);
  });

  it('a block from a quote goes after the quote', () => {
    const doc = '> quoted';
    const view = mount(doc, doc.length);
    runBlockCommand(view, item('pagetree'));
    expect(view.state.doc.toString()).toBe(`> quoted\n\n${TREE}\n`);
  });
});

describe('the «/» menu path', () => {
  function pick(doc: string, id: string): EditorView {
    const view = mount(doc, doc.length);
    const result = slashMenu({ state: view.state, pos: doc.length, explicit: false, aborted: false } as never)!;
    const option = result.options.find((o) => (o.label as string).includes(item(id).aliases.split(' ')[0]))!;
    (option.apply as (v: EditorView, c: unknown, from: number, to: number) => void)(view, option, result.from, doc.length);
    return view;
  }

  it('after text in a list item: the block goes after the list', () => {
    const view = pick('- one\n- two /pagetree', 'pagetree');
    expect(view.state.doc.toString()).toBe(`- one\n- two\n\n${TREE}\n`);
  });

  it('on an empty item: replaces the marker, at column 0', () => {
    const view = pick('- one\n  - /pagetree', 'pagetree');
    expect(view.state.doc.toString()).toBe(`- one\n\n${TREE}\n`);
  });
});

describe('a block run from a table or right under text', () => {
  const TABLE = '| a | b |\n| --- | --- |\n| 1 | 2 |';
  it('from a row of the open table markdown it goes after the whole table, with a blank line', () => {
    const doc = `Para.\n\n${TABLE}\n\nAfter.`;
    const view = mount(doc, doc.indexOf('| 1') + 2);
    runBlockCommand(view, item('divider'));
    expect(view.state.doc.toString()).toContain(`Para.\n\n${TABLE}\n\n---\n`);
  });

  it('a divider under a paragraph does not make it a setext heading', () => {
    const doc = 'Para.';
    const view = mount(doc, doc.length);
    runBlockCommand(view, item('divider'));
    expect(view.state.doc.toString().startsWith('Para.\n\n---')).toBe(true);
  });
});

describe('a block run from the blank line right under a table', () => {
  it('keeps that blank line as the separator, so the new table does not merge into the old one', () => {
    const TABLE = '| a | b |\n| --- | --- |\n| 1 | 2 |';
    const doc = `${TABLE}\n\nAfter.`;
    const view = mount(doc, TABLE.length + 1);
    runBlockCommand(view, item('divider'));
    expect(view.state.doc.toString().startsWith(`${TABLE}\n\n---`)).toBe(true);
  });
});
