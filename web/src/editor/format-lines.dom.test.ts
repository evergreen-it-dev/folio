// @vitest-environment jsdom
/**
 * A whole-line selection (a triple click) includes the line's hidden marker:
 * `## `, `- `, `> [!NOTE] `. Inline marks and a status badge used to wrap it
 * (`**## Heading**`), turning the heading or item into a paragraph showing its
 * marker. They now go on the visible text of each line, and a triple click
 * itself selects just that text.
 */
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { clearFormatCommand, formatCommand, highlightColorCommand, linkCommand } from './format-toolbar';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';
import { insertStatus } from './status-widget';
import { lineTextSelection } from './callout-select';

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  document.body.replaceChildren();
});

function mount(doc: string, from: number, to: number): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' })],
      selection: EditorSelection.single(from, to),
    }),
    parent: document.body,
  });
  views.push(view);
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  return view;
}

/** A triple click's range: the whole line and its line break. */
const lineOf = (doc: string, text: string): [number, number] => {
  const from = doc.lastIndexOf('\n', doc.indexOf(text)) + 1;
  const end = doc.indexOf('\n', from);
  return [from, end + 1];
};

describe('inline formats on whole lines', () => {
  it('a triple-clicked heading gets bold inside its `## `, and loses it the same way', () => {
    const doc = '## Heading two\n\nText.\n';
    const view = mount(doc, ...lineOf(doc, 'Heading'));
    formatCommand('bold')(view);
    expect(view.state.doc.toString()).toBe('## **Heading two**\n\nText.\n');
    view.dispatch({ selection: EditorSelection.single(...lineOf(view.state.doc.toString(), 'Heading')) });
    formatCommand('bold')(view);
    expect(view.state.doc.toString()).toBe(doc);
  });

  it('a list item and a callout keep their markers; each line is marked on its own', () => {
    const list = '- item one\n- item two\n';
    const v1 = mount(list, 0, list.length - 1);
    formatCommand('strike')(v1);
    expect(v1.state.doc.toString()).toBe('- ~~item one~~\n- ~~item two~~\n');
    const callout = '> [!NOTE] Titled\n> Body line.\n';
    const v2 = mount(callout, 0, callout.length - 1);
    highlightColorCommand('green')(v2);
    expect(v2.state.doc.toString()).toBe('> [!NOTE] ==Titled=={.green}\n> ==Body line.=={.green}\n');
  });

  it('lines with nothing to mark (blank, a table row) are skipped', () => {
    const doc = 'One.\n\n| a | b |\n| --- | --- |\n\nTwo.\n';
    const view = mount(doc, 0, doc.length - 1);
    formatCommand('bold')(view);
    expect(view.state.doc.toString()).toBe('**One.**\n\n| a | b |\n| --- | --- |\n\n**Two.**\n');
  });

  it('a selection inside one line is left to the usual path', () => {
    const doc = '## Heading two\n';
    const view = mount(doc, 3, 10);
    formatCommand('italic')(view);
    expect(view.state.doc.toString()).toBe('## *Heading* two\n');
    clearFormatCommand(view);
  });
});

describe('a status badge on a whole line', () => {
  it('tags the heading text, not its `## `', () => {
    const doc = '## Heading two\n';
    const view = mount(doc, ...lineOf(doc, 'Heading'));
    insertStatus(view);
    expect(view.state.doc.toString()).toBe('## :status[Heading two]\n');
  });

  it('right after a colon it brings a space (`::status` is no badge in Reading)', () => {
    const doc = 'Owner:\n';
    const view = mount(doc, 6, 6);
    insertStatus(view);
    expect(view.state.doc.toString().startsWith('Owner: :status[')).toBe(true);
  });
});

describe('a link on a whole line', () => {
  it('goes on the heading text: the selection is narrowed before the link popover opens', () => {
    const doc = '## Heading two\n\nText.\n';
    const view = mount(doc, ...lineOf(doc, 'Heading'));
    linkCommand(view);
    expect(view.state.doc.toString()).toBe(doc);
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe('Heading two');
  });

  it('over a callout (title and body) it takes the title only', () => {
    const doc = '> [!NOTE] Titled\n> Body line.\n';
    const view = mount(doc, 0, doc.length - 1);
    linkCommand(view);
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe('Titled');
  });
});

describe('what a triple click selects outside callouts', () => {
  const doc = '# Title\n\n## Heading two\n\n- item one\n- item two\n\n> plain quote\n\nPara.\n\n```\n- code line\n```\n';
  const sel = (text: string) => {
    const s = EditorState.create({ doc, extensions: [markdownEditorExtensions()] });
    ensureSyntaxTree(s, s.doc.length, 5000);
    const r = lineTextSelection(s, doc.indexOf(text));
    return r ? s.sliceDoc(r.anchor, r.head) : null;
  };

  it('the visible text of the line, without its hidden marker or the line break', () => {
    expect(sel('Heading two')).toBe('Heading two');
    expect(sel('item one')).toBe('item one');
    expect(sel('plain quote')).toBe('plain quote');
    expect(sel('Para.')).toBe('Para.');
  });

  it('leaves code to CodeMirror', () => {
    expect(sel('- code line')).toBeNull();
  });
});

describe('inline formats over several blocks (owner, 29.11.2026)', () => {
  const DOC = [
    'Para with **bold** and :status[Done]{color=green}.',
    '',
    '[//]: # (folio-table: w=1:130px)',
    '',
    '| A | B |',
    '| --- | --- |',
    '| <br>1. **x** | ==hi== |',
    '',
    '```js',
    'const x = 1;',
    '```',
    '',
    '::pagetree{depth=2}',
    '',
    '![img](a.png)',
    '',
    'After.',
    '',
  ].join('\n');
  const untouched = (doc: string) => {
    for (const line of ['[//]: # (folio-table: w=1:130px)', '| <br>1. **x** | ==hi== |', 'const x = 1;', '::pagetree{depth=2}', '![img](a.png)']) {
      expect(doc.split('\n')).toContain(line);
    }
  };

  it('bold marks each prose block and leaves the table, the fence, the directive and the image alone', () => {
    const view = mount(DOC, DOC.indexOf('with'), DOC.length - 1);
    formatCommand('bold')(view);
    const doc = view.state.doc.toString();
    untouched(doc);
    expect(doc).toContain('**After.**');
  });

  it('a status badge goes on each prose block, never across the table', () => {
    const view = mount(DOC, 0, DOC.length - 1);
    insertStatus(view);
    const doc = view.state.doc.toString();
    untouched(doc);
    // The badge inside the paragraph gives its label, not its directive.
    expect(doc.split('\n')[0]).toBe(':status[Para with bold and Done.]');
    expect(doc).toContain(':status[After.]');
  });

  it('inline code takes the other marks off first, so nothing turns literal', () => {
    const view = mount(DOC, 0, DOC.indexOf('\n'));
    formatCommand('code')(view);
    expect(view.state.doc.toString().split('\n')[0]).toBe('`Para with bold and Done.`');
  });

  it('clear format over the blocks leaves the table cells as they are', () => {
    const view = mount(DOC, 0, DOC.length - 1);
    clearFormatCommand(view);
    const doc = view.state.doc.toString();
    untouched(doc);
    expect(doc.split('\n')[0]).toBe('Para with bold and :status[Done]{color=green}.');
  });
});
