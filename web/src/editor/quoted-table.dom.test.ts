// @vitest-environment jsdom
/**
 * A table inside a callout or toggle: inserted with the `> ` prefix on every
 * line, drawn as the editable grid inside the callout's frame, and written back
 * quoted. Collapsing the toggle hides the grid.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { blockItemById, runBlockCommand } from './block-commands';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';
import { toggleFoldAt } from './toggle-fold';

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

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
const TABLE = ['> | a | b |', '> | --- | --- |', '> | 1 | 2 |'];

describe('inserting a table into a callout', () => {
  it('toolbar: from a body line with text the table opens after it, every line quoted', () => {
    const doc = '> [!toggle]+ Title\n> body\n\nafter';
    const view = mount(doc, doc.indexOf('body') + 2);
    runBlockCommand(view, blockItemById('table')!);
    const out = view.state.doc.toString().split('\n');
    expect(out.slice(0, 3)).toEqual(['> [!toggle]+ Title', '> body', '>']);
    const rows = out.slice(3, 7);
    expect(rows.every((r) => r.startsWith('> |') || r.startsWith('> |'))).toBe(true);
    expect(rows.length).toBe(5 - 1); // header, delimiter, two empty body rows
    expect(out[7]).toBe('> ');
    expect(out.slice(8)).toEqual(['', 'after']);
    expect(view.state.selection.main.head).toBe(view.state.doc.line(8).to);
  });

  it('toolbar: on an empty body line the table replaces it behind a separator', () => {
    const doc = '> [!NOTE] Title\n> ';
    const view = mount(doc, doc.length);
    runBlockCommand(view, blockItemById('table')!);
    const out = view.state.doc.toString().split('\n');
    expect(out[0]).toBe('> [!NOTE] Title');
    expect(out[1]).toBe('>');
    expect(out[2].startsWith('> | ')).toBe(true);
    expect(out[out.length - 1]).toBe('> ');
    expect(out.every((l) => l.startsWith('>'))).toBe(true);
  });

  it('slash: typing /table on a quoted line writes a quoted table', () => {
    const doc = '> [!toggle]+ Title\n> /table';
    const view = mount(doc, doc.length);
    const item = blockItemById('table')!;
    const slash = doc.indexOf('/');
    item.insert(view, slash, doc.length, null);
    const out = view.state.doc.toString().split('\n');
    expect(out.every((l) => l.startsWith('>'))).toBe(true);
    expect(out[1]).toBe('>');
    expect(out[2].startsWith('> | ')).toBe(true);
  });

  it('a table outside any quote is unchanged', () => {
    const view = mount('', 0);
    runBlockCommand(view, blockItemById('table')!);
    expect(view.state.doc.toString().startsWith('| ')).toBe(true);
  });
});

describe('a quoted table in live mode', () => {
  const doc = ['> [!toggle]+ Title', '> intro', '>', ...TABLE, '>', '> tail', '', 'after'].join('\n');

  it('renders as the grid inside the callout frame', async () => {
    const view = mount(doc, doc.length);
    await settle();
    const slot = view.dom.querySelector('.cm-md-block-slot.cm-md-callout')!;
    expect(slot).toBeTruthy();
    expect(slot.classList.contains('cm-md-callout-toggle')).toBe(true);
    const grid = slot.querySelector('.cm-md-table-widget')!;
    expect(grid.querySelectorAll('th').length).toBe(2);
    expect(grid.querySelectorAll('td').length).toBe(2);
  });

  it('edits write back with the prefix on every line', async () => {
    const view = mount(doc, doc.length);
    await settle();
    const cell = view.dom.querySelector<HTMLElement>('.cm-md-table-widget td[data-row="0"][data-col="0"]')!;
    cell.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    cell.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    const field = view.dom.querySelector<HTMLTextAreaElement>('.cm-md-cellinput');
    expect(field).toBeTruthy();
    field!.value = 'edited';
    field!.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'edited' }));
    field!.dispatchEvent(new FocusEvent('blur'));
    const out = view.state.doc.toString().split('\n');
    const body = out.slice(3, 6);
    expect(body.every((l) => l.startsWith('> |'))).toBe(true);
    expect(body.join('\n')).toContain('edited');
    expect(out[2]).toBe('>');
    expect(out[6]).toBe('>');
    expect(out.slice(7)).toEqual(['> tail', '', 'after']);
  });

  it('collapsing the toggle hides the grid', async () => {
    const view = mount(doc, doc.length);
    await settle();
    expect(view.dom.querySelector('.cm-md-table-widget')).toBeTruthy();
    toggleFoldAt(view, 0);
    await settle();
    expect(view.dom.querySelector('.cm-md-table-widget')).toBeNull();
    toggleFoldAt(view, 0);
    await settle();
    expect(view.dom.querySelector('.cm-md-table-widget')).toBeTruthy();
  });
});

describe('every block inserted into a callout body stays quoted and inside it', () => {
  const doc = '> [!toggle]+ Title\n> body\n\nafter';
  const run = (id: string, text = doc, at = text.indexOf('body') + 2) => {
    const view = mount(text, at);
    runBlockCommand(view, blockItemById(id)!);
    return view;
  };
  const quoted = (view: EditorView) => {
    const out = view.state.doc.toString().split('\n');
    const end = out.indexOf('');
    return { out, end, inside: out.slice(0, end) };
  };

  it.each([
    ['code', '> ```'],
    ['mermaid', '> ```mermaid'],
    ['divider', '> ---'],
    ['pagetree', '> ::pagetree{depth=2}'],
  ])('%s: written quoted behind a separator, the doc after the quote untouched', (id, first) => {
    const { out, end, inside } = quoted(run(id));
    expect(inside.slice(0, 3)).toEqual(['> [!toggle]+ Title', '> body', '>']);
    expect(inside[3]).toBe(first);
    expect(inside.every((l) => l.startsWith('>'))).toBe(true);
    expect(end).toBe(out.length - 2);
    expect(out.slice(end)).toEqual(['', 'after']);
  });

  it('slash: `> /code` on a blank body line writes the quoted fence in its place', () => {
    const text = '> [!NOTE]\n> /code';
    const view = mount(text, text.length);
    blockItemById('code')!.insert(view, text.indexOf('/'), text.length, null);
    const out = view.state.doc.toString().split('\n');
    expect(out.slice(0, 3)).toEqual(['> [!NOTE]', '>', '> ```']);
    expect(out.every((l) => l.startsWith('>'))).toBe(true);
  });

  it('image: the picker is armed on a quoted line of its own', () => {
    const view = run('image');
    const out = view.state.doc.toString().split('\n');
    expect(out.slice(0, 4)).toEqual(['> [!toggle]+ Title', '> body', '>', '> ']);
    expect(view.state.selection.main.head).toBe(view.state.doc.line(4).to);
  });

  it('a callout asked for inside a callout opens as a sibling after it', () => {
    const out = run('note').state.doc.toString();
    expect(out.startsWith('> [!toggle]+ Title\n> body\n\n> [!NOTE]')).toBe(true);
  });
});

describe('widgets for blocks in a callout body', () => {
  it('a quoted mermaid fence renders its widget in the frame; collapse hides it', async () => {
    const text = '> [!toggle]+ T\n>\n> ```mermaid\n> graph TD\n>   A-->B\n> ```\n>\n> tail\n\nafter';
    const view = mount(text, text.length);
    await settle();
    expect(view.dom.querySelector('.cm-md-block-slot.cm-md-callout .cm-md-mermaid')).toBeTruthy();
    toggleFoldAt(view, 0);
    await settle();
    expect(view.dom.querySelector('.cm-md-mermaid')).toBeNull();
  });

  it('a quoted ::pagetree and image render widgets inside the frame', async () => {
    const text = '> [!NOTE]\n>\n> ::pagetree{depth=2}\n>\n> ![alt](a.png)\n\nafter';
    const view = mount(text, text.length);
    await settle();
    const slots = view.dom.querySelectorAll('.cm-md-block-slot.cm-md-callout-note');
    expect(slots.length).toBe(2);
    expect(view.dom.querySelector('.cm-md-pagetree')).toBeTruthy();
  });

  it('a quoted code fence and divider keep their source lines inside the callout', async () => {
    const text = '> [!NOTE]\n>\n> ```js\n> x\n> ```\n>\n> ---\n\nafter';
    const view = mount(text, text.length);
    await settle();
    expect(view.dom.querySelectorAll('.cm-md-callout.cm-md-code-line').length).toBe(3);
    expect(view.dom.querySelector('.cm-md-callout.cm-md-hr')).toBeTruthy();
  });
});

describe('the mermaid fence reader on a quoted fence', () => {
  it('strips the prefix from code and fence lines, and writing it back re-quotes every line', async () => {
    const { mermaidFenceAt, quoteLines } = await import('./live-decorations');
    const { syntaxTree } = await import('@codemirror/language');
    const text = '> [!NOTE]\n>\n> ```mermaid\n> graph TD\n>   A-->B\n> ```\n';
    const view = mount(text, 0);
    const fence = mermaidFenceAt(view.state.doc, syntaxTree(view.state), text.indexOf('> ```mermaid'))!;
    expect(fence.prefix).toBe('> ');
    expect(fence.open).toBe('```mermaid');
    expect(fence.code).toBe('graph TD\n  A-->B');
    expect(quoteLines(`${fence.open}\n${fence.code}\n${fence.close}`, fence.prefix)).toBe(text.slice(text.indexOf('> ```mermaid')).trimEnd());
  });
});
