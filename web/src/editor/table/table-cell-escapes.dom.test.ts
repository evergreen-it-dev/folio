// @vitest-environment jsdom
/**
 * Typing in an open table cell keeps the backslash escapes of its plain text:
 * `\*e` is a literal asterisk, and a keystroke elsewhere in the cell must not
 * turn it into `*e` (which the next render reads as formatting).
 */
import { forceParsing } from '@codemirror/language';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { displayToRawOffset, parseInlineTree, visibleLength } from './model/gfm-table';
import { createCellInput } from './ui/cell-field';
import { livePreview, livePreviewConfig } from '../live-preview';
import { markdownEditorExtensions } from '../markdown-setup';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();
const views: EditorView[] = [];
afterEach(() => {
  localStorage.clear();
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

const SAMPLES = [
  '\\*e',
  'a \\_b\\_ c',
  'x \\| y',
  '\\[not a link\\](x)',
  'back \\\\ slash',
  'tick \\` here',
  '\\# heading-like',
  '\\<b> tag',
  '**bold \\* inside** tail',
  '\\*one\\* and *two* and \\\\\\*',
  'one\\*\none\\_ two',
];

const mount = (raw: string, withImages: boolean) => {
  const field = createCellInput(raw, 0, 0, withImages ? (src) => `r:${src}` : undefined);
  document.body.appendChild(field);
  return field;
};
const input = (field: HTMLElement) => field.dispatchEvent(new InputEvent('input', { bubbles: true }));

describe.each([
  ['with pictures', true],
  ['without', false],
])('escapes in an open cell, %s', (_name, withImages) => {
  it.each(SAMPLES)('keeps %j through a read-back', (raw) => {
    const field = mount(raw, withImages);
    expect(field.value).toBe(raw);
    input(field);
    expect(field.value).toBe(raw);
  });

  it.each(SAMPLES)('keeps %j when a character is typed at the start and at the end', (raw) => {
    const field = mount(raw, withImages);
    const spans = field.querySelectorAll('.cm-md-cell-text');
    spans[0].prepend(document.createTextNode('A'));
    spans[spans.length - 1].append(document.createTextNode('Z'));
    input(field);
    expect(field.value).toBe(`A${raw.slice(0, raw.length)}Z`.replace(/^A(.*)\n/, 'A$1\n').replace(/\n(.*)Z$/s, '\n$1Z'));
  });

  it('puts the caret on the characters it was set between, escapes counted', () => {
    const raw = 'a \\*b\\* c';
    const field = mount(raw, withImages);
    for (let at = 0; at <= raw.length; at++) {
      field.setSelectionRange(at, at);
      expect(field.selectionStart).toBe(at);
    }
  });
});

describe('the maps count the escape as the characters it is written with', () => {
  it('displayToRawOffset and visibleLength agree with the written text', () => {
    const raw = 'a \\*b\\* c';
    const total = parseInlineTree(raw, true).reduce((sum, node) => sum + visibleLength(node), 0);
    expect(total).toBe(raw.length);
    for (let at = 0; at <= raw.length; at++) expect(displayToRawOffset(raw, at, undefined, true)).toBe(at);
  });

  it('the grid still shows the character, not the escape', () => {
    const text = parseInlineTree('\\*e', false).map((node) => node.text).join('');
    expect(text).toBe('*e');
  });
});

describe.each([
  ['live', true],
  ['not live', false],
])('through the real table write-back, %s', (_name, live) => {
  const DOC = ['# page', '', '| h0 | h1 | h2 | h3 |', '| --- | --- | --- | --- |', '| x \\| y | a \\\\ b | `a\\|b` | z |', '', 'tail', ''].join('\n');
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  const row = (view: EditorView) => view.state.doc.toString().split('\n').find((line) => line.startsWith('| ') && line.includes('z'))!;
  const cells = (line: string) => line.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.trim());

  it.each([
    [0, 'x \\| y', 'Qx \\| y'],
    [1, 'a \\\\ b', 'Qa \\\\ b'],
    [2, '`a\\|b`', 'Q`a\\|b`'],
  ])('column %i: one character typed elsewhere keeps %s and does not split the cell', async (col, before, after) => {
    localStorage.setItem('folio:flag:tableLiveWrite', live ? '1' : '0');
    const view = new EditorView({
      state: EditorState.create({
        doc: DOC,
        extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' })],
        selection: EditorSelection.single(0),
      }),
      parent: document.body,
    });
    views.push(view);
    forceParsing(view, view.state.doc.length, 1000);
    expect(cells(row(view))[col]).toBe(before);
    view.dom.querySelector(`[data-row="0"][data-col="${col}"]`)!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    const field = view.dom.querySelector<HTMLTextAreaElement>('.cm-md-cellinput')!;
    field.querySelector('.cm-md-cell-text')!.prepend(document.createTextNode('Q'));
    field.dispatchEvent(new InputEvent('input', { bubbles: true }));
    await settle();
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    await settle();
    const written = cells(row(view));
    expect(written).toHaveLength(4);
    expect(written[col]).toBe(after);
    expect(written[3]).toBe('z');
    // The other two cells are as they were.
    [0, 1, 2].filter((c) => c !== col).forEach((c) => expect(written[c]).toBe(cells(DOC.split('\n')[4])[c]));
  });

  it('a backslash typed right before a pipe is written as one escape, and the row keeps its four cells', async () => {
    localStorage.setItem('folio:flag:tableLiveWrite', live ? '1' : '0');
    const view = new EditorView({
      state: EditorState.create({
        doc: DOC,
        extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' })],
        selection: EditorSelection.single(0),
      }),
      parent: document.body,
    });
    views.push(view);
    forceParsing(view, view.state.doc.length, 1000);
    view.dom.querySelector('[data-row="0"][data-col="3"]')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    const field = view.dom.querySelector<HTMLTextAreaElement>('.cm-md-cellinput')!;
    field.value = 'p \\| q';
    await settle();
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    await settle();
    const written = cells(view.state.doc.toString().split('\n')[4]);
    expect(written).toHaveLength(4);
    expect(written[3]).toBe('p \\| q');
    expect(written.slice(0, 3)).toEqual(['x \\| y', 'a \\\\ b', '`a\\|b`']);
  });
});
