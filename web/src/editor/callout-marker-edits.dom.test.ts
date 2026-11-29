// @vitest-environment jsdom
/**
 * A callout's marker line keeps its shape under the toolbar: a line style
 * (heading, list, task), the quote toggle, or a format button with nothing
 * selected used to turn `> [!NOTE] Title` into a quote showing `[!NOTE]` as text.
 */
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { blockItemById, runBlockCommand } from './block-commands';
import { formatCommand, quoteCommand } from './format-toolbar';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function mount(doc: string, head: number): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' })],
      selection: EditorSelection.single(head),
    }),
    parent: document.body,
  });
  views.push(view);
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  return view;
}

const TITLED = '> [!NOTE] Title\n> Body.\n';
const UNTITLED = '> [!NOTE]\n> Body.\n';

describe('toolbar on a callout marker line', () => {
  it.each(['heading1', 'heading2', 'list', 'ordered', 'task'])('%s leaves the marker line alone', (id) => {
    const view = mount(TITLED, TITLED.indexOf('Title') + 2);
    runBlockCommand(view, blockItemById(id)!);
    expect(view.state.doc.toString()).toBe(TITLED);
  });

  it('a line style over the whole callout restyles only its body', () => {
    const view = mount(TITLED, 0);
    view.dispatch({ selection: EditorSelection.range(TITLED.indexOf('Title'), TITLED.length - 1) });
    runBlockCommand(view, blockItemById('heading2')!);
    expect(view.state.doc.toString()).toBe('> [!NOTE] Title\n> ## Body.\n');
  });

  it('the quote toggle leaves a callout as it is', () => {
    const view = mount(TITLED, TITLED.indexOf('Title'));
    quoteCommand(view);
    expect(view.state.doc.toString()).toBe(TITLED);
  });

  it('a format button with nothing selected at an untitled marker brings the separating space', () => {
    const view = mount(UNTITLED, '> [!NOTE]'.length);
    formatCommand('bold')(view);
    expect(view.state.doc.toString()).toBe('> [!NOTE] ****\n> Body.\n');
    expect(view.state.selection.main.head).toBe('> [!NOTE] **'.length);
  });
});

describe('line styles over a selection that crosses a table or a fence', () => {
  const DOC = 'Para.\n\n[//]: # (folio-table: w=1:130px)\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```\ncode\n```\n\nAfter.\n';
  it.each(['list', 'ordered', 'task', 'heading2'])('%s styles the prose lines only', (id) => {
    const view = mount(DOC, 0);
    view.dispatch({ selection: EditorSelection.range(0, DOC.length - 1) });
    runBlockCommand(view, blockItemById(id)!);
    const doc = view.state.doc.toString();
    for (const line of ['[//]: # (folio-table: w=1:130px)', '| a | b |', '| --- | --- |', '| 1 | 2 |', '```', 'code']) expect(doc.split('\n')).toContain(line);
    expect(doc.split('\n')[0]).not.toBe('Para.');
  });
});

describe('the quote toggle over a table', () => {
  it('quotes the prose lines and leaves the table rows whole', () => {
    const doc = 'Para.\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n';
    const view = mount(doc, 0);
    view.dispatch({ selection: EditorSelection.range(0, doc.length - 1) });
    quoteCommand(view);
    expect(view.state.doc.toString()).toBe('> Para.\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n');
  });
});
