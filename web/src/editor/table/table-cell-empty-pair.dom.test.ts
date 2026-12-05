// @vitest-environment jsdom
/**
 * A format hotkey or button pressed in a table cell with a caret and nothing
 * selected writes an empty pair (`****`). It must not be left in the cell: it
 * goes when the caret leaves it, the cell blurs, or Tab / Enter / Escape is
 * pressed, if nothing was typed into it — with the cell written live
 * (`tableLiveWrite`) and without.
 */
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { attachFieldFormatting } from '../format-bar';
import { livePreview, livePreviewConfig } from '../live-preview';
import { markdownEditorExtensions } from '../markdown-setup';
import { parseGfmTable } from './model/gfm-table';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const DOC = ['# page', '', '| h0 | h1 |', '| --- | --- |', '| one two | b |', '', 'tail', ''].join('\n');
const views: EditorView[] = [];

function mount(): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc: DOC,
      extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' })],
      selection: EditorSelection.single(0),
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

afterEach(() => {
  localStorage.clear();
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function open(view: EditorView): HTMLTextAreaElement {
  const cell = view.dom.querySelector<HTMLElement>('[data-row="0"][data-col="0"]')!;
  cell.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  return view.dom.querySelector<HTMLTextAreaElement>('.cm-md-cellinput')!;
}

function key(field: HTMLElement, init: KeyboardEventInit & { key: string }): void {
  field.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
}

const bold = (field: HTMLElement) => key(field, { key: 'b', ctrlKey: true });
const italic = (field: HTMLElement) => key(field, { key: 'i', ctrlKey: true });
const strike = (field: HTMLElement) => key(field, { key: 'x', ctrlKey: true, shiftKey: true });
const row = (view: EditorView) => parseGfmTable(view.state.doc.toString().split('\n').slice(2, 5).join('\n'))!.rows[0][0];

describe.each([
  ['live', true],
  ['not live', false],
])('a table cell, %s', (_name, live) => {
  const setup = () => {
    if (live) localStorage.setItem('folio:flag:tableLiveWrite', '1');
    const view = mount();
    const field = open(view);
    field.setSelectionRange(3, 3);
    return { view, field };
  };

  it('keeps the pair while the caret is inside it, and writes nothing to the document', async () => {
    const { view, field } = setup();
    const before = view.state.doc.toString();
    bold(field);
    expect(field.value).toBe('one**** two');
    await settle();
    expect(view.state.doc.toString()).toBe(before);
  });

  it('typing into the pair keeps it, and the document gets it', async () => {
    const { view, field } = setup();
    bold(field);
    field.setRangeText('x', 5, 5, 'end');
    field.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'x' }));
    expect(field.value).toBe('one**x** two');
    key(field, { key: 'Tab' });
    await settle();
    expect(row(view)).toBe('one**x** two');
  });

  it('takes the pair out when the caret moves away', async () => {
    const { view, field } = setup();
    strike(field);
    expect(field.value).toContain('~~~~');
    field.setSelectionRange(0, 0);
    document.dispatchEvent(new Event('selectionchange'));
    expect(field.value).toBe('one two');
    expect(field.selectionStart).toBe(0);
    key(field, { key: 'Tab' });
    await settle();
    expect(row(view)).toBe('one two');
    expect(view.state.doc.toString()).toBe(DOC);
  });

  it.each(['Tab', 'Enter', 'Escape'])('%s leaves no pair in the document', async (name) => {
    const { view, field } = setup();
    bold(field);
    key(field, { key: name });
    await settle();
    expect(view.state.doc.toString()).not.toMatch(/\*\*\*\*/);
    expect(view.state.doc.toString()).not.toContain('**');
  });

  it('two formats at one caret: both pairs stay while it is inside, and both go together', async () => {
    const { view, field } = setup();
    const before = view.state.doc.toString();
    bold(field);
    italic(field);
    expect(field.value).toBe('one****** two');
    await settle();
    expect(view.state.doc.toString()).toBe(before);
    field.setSelectionRange(0, 0);
    document.dispatchEvent(new Event('selectionchange'));
    expect(field.value).toBe('one two');
    key(field, { key: 'Tab' });
    await settle();
    expect(view.state.doc.toString()).toBe(before);
  });

  it.each(['Tab', 'Enter', 'Escape'])('two formats and %s leave nothing behind', async (name) => {
    const { view, field } = setup();
    bold(field);
    strike(field);
    key(field, { key: name });
    await settle();
    expect(view.state.doc.toString()).not.toMatch(/\*\*|~~/);
  });

  it('two formats, then text typed inside: all of it stays', () => {
    const { field } = setup();
    bold(field);
    italic(field);
    field.setRangeText('x', 6, 6, 'end');
    field.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'x' }));
    field.dispatchEvent(new FocusEvent('blur'));
    expect(field.value).toBe('one***x*** two');
  });

  it('the same button twice takes its own pair out, the other stays tracked', () => {
    const { field } = setup();
    bold(field);
    strike(field);
    strike(field);
    expect(field.value).toBe('one**** two');
    field.dispatchEvent(new FocusEvent('blur'));
    expect(field.value).toBe('one two');
  });

  it('blur leaves no pair in the document', async () => {
    const { view, field } = setup();
    bold(field);
    field.dispatchEvent(new FocusEvent('blur'));
    await settle();
    expect(view.state.doc.toString()).toBe(DOC);
  });

  it('wraps nothing inside inline code and widens over a partial run', () => {
    if (live) localStorage.setItem('folio:flag:tableLiveWrite', '1');
    const view = mount();
    const field = open(view);
    field.value = 'a `code` ==mark== z';
    field.setSelectionRange(4, 4);
    bold(field);
    expect(field.value).toBe('a `code` ==mark== z');
    field.setSelectionRange(10, 19);
    strike(field);
    expect(field.value).toBe('a `code` ~~==mark== z~~');
  });
});

describe('attachFieldFormatting on a plain field', () => {
  function field(value: string, at: number): HTMLTextAreaElement {
    const el = document.createElement('textarea');
    document.body.appendChild(el);
    el.value = value;
    el.focus();
    el.setSelectionRange(at, at);
    return el;
  }

  it('leaves an empty highlight pair until the caret leaves, then removes it', () => {
    const el = field('one two', 3);
    const handle = attachFieldFormatting(el);
    handle.exec({ kind: 'highlight', pick: 'yellow' });
    expect(el.value).toBe('one==== two');
    expect(handle.emptyPairPending()).toBe(true);
    el.setSelectionRange(0, 0);
    document.dispatchEvent(new Event('selectionchange'));
    expect(el.value).toBe('one two');
    expect(handle.emptyPairPending()).toBe(false);
    handle.destroy();
  });

  it('a coloured pair goes on blur; typed text stays', () => {
    const el = field('ab', 1);
    const handle = attachFieldFormatting(el);
    handle.exec({ kind: 'highlight', pick: 'green' });
    expect(el.value).toBe('a===={.green}b');
    el.dispatchEvent(new FocusEvent('blur'));
    expect(el.value).toBe('ab');
    el.setSelectionRange(1, 1);
    handle.exec({ kind: 'format', format: 'italic' });
    el.setRangeText('x', 2, 2, 'end');
    el.dispatchEvent(new FocusEvent('blur'));
    expect(el.value).toBe('a*x*b');
    handle.destroy();
  });
});
