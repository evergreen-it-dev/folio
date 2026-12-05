// @vitest-environment jsdom
/**
 * Popovers opened from a table cell write over a range saved when they opened. With live-write on a collaborator's
 * edit to the same cell merges into the field meanwhile: two real `EditorView`s over two Y.Docs (as in
 * `table-live-write.dom.test.ts`), B types at the start of the cell while A's popover is up, then A applies.
 */
import { Compartment, EditorSelection, EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { undoKeymap } from '../collab/undo';
import { folioCollab } from '../collab-sync';
import { t } from '../i18n';
import { livePreview, livePreviewConfig } from '../live-preview';
import { markdownEditorExtensions } from '../markdown-setup';
import { ensureSyntaxTree } from '@codemirror/language';
import { tableRangeAt, quoteLines, unquoteLines } from '../live-decorations';
import { lineChanges } from './model/line-changes';
import { parseGfmTable, serializeGfmTable, setCell, type GfmTable } from './model/gfm-table';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const IMG = '![p](/p.png)';
const BADGE = ':status[S]{color=red}';
const DOC = ['# page', '', '| h0 | h1 |', '| --- | --- |', '| plain | x |', `| ${IMG} ${IMG} | ${BADGE} ${BADGE} |`, '', 'tail', ''].join('\n');

const views: EditorView[] = [];
const docs: Y.Doc[] = [];

function peer(ydoc: Y.Doc, initial: string) {
  docs.push(ydoc);
  const ytext = ydoc.getText('content');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const view = new EditorView({
    state: EditorState.create({
      doc: initial,
      extensions: [
        markdownEditorExtensions(),
        livePreview,
        new Compartment().of(livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' })),
        keymap.of(undoKeymap),
        folioCollab(ytext, new Awareness(ydoc), { undoManager: new Y.UndoManager(ytext, { captureTimeout: 0 }) }),
      ],
      selection: EditorSelection.single(0),
    }),
    parent: host,
  });
  views.push(view);
  return { view, host };
}

function pair() {
  const docA = new Y.Doc();
  docA.getText('content').insert(0, DOC);
  const docB = new Y.Doc();
  Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
  docA.on('update', (u: Uint8Array, origin: unknown) => origin !== 'relay' && queueMicrotask(() => Y.applyUpdate(docB, u, 'relay')));
  docB.on('update', (u: Uint8Array, origin: unknown) => origin !== 'relay' && queueMicrotask(() => Y.applyUpdate(docA, u, 'relay')));
  return { a: peer(docA, DOC), b: peer(docB, DOC) };
}

function tableOf(view: EditorView): { table: GfmTable; written: string; from: number; prefix: string } {
  const tree = ensureSyntaxTree(view.state, view.state.doc.length, 5000)!;
  const range = tableRangeAt(view.state.doc, tree, view.state.doc.toString().indexOf('\n| ') + 1)!;
  const written = view.state.doc.sliceString(range.from, range.to);
  return { table: parseGfmTable(range.prefix ? unquoteLines(written) : written)!, written, from: range.from, prefix: range.prefix };
}
/** What B's own widget writes when B sets a cell. */
function bSets(view: EditorView, row: number, col: number, value: string): void {
  const { table, written, from, prefix } = tableOf(view);
  const next = serializeGfmTable(setCell(table, row, col, value));
  view.dispatch({ changes: lineChanges(written, quoteLines(next, prefix)).map((c) => ({ from: from + c.from, to: from + c.to, insert: c.insert })) });
}
const cellOf = (view: EditorView, row: number, col: number) => tableOf(view).table.rows[row][col];
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

function open(host: HTMLElement, row: number, col: number): HTMLTextAreaElement {
  host.querySelector(`[data-row="${row}"][data-col="${col}"]`)!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  return host.querySelector<HTMLTextAreaElement>('.cm-md-cellinput')!;
}
const click = (el: Element) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
const enter = (el: HTMLElement) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
const toast = () => document.querySelector('.folio-editor__toast, .cm-editor ~ .folio-editor__toast')?.textContent ?? null;

beforeEach(() => localStorage.setItem('folio:flag:tableLiveWrite', '1'));
afterEach(() => {
  localStorage.clear();
  views.splice(0).forEach((v) => v.destroy());
  docs.splice(0).forEach((d) => d.destroy());
  document.body.replaceChildren();
});

describe('a collaborator edits the cell while a popover is up (live-write on)', () => {
  it('link: the write goes over the words wherever they have moved to', async () => {
    const { a, b } = pair();
    const field = open(a.host, 0, 0);
    field.setSelectionRange(0, 5);
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'K', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    const input = document.querySelector<HTMLInputElement>('.folio-link-pop__input')!;
    bSets(b.view, 0, 0, 'ABplain');
    await settle();
    expect(field.value).toBe('ABplain');
    input.value = 'https://example.org';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    enter(input);
    await settle();
    expect(field.value).toBe('AB[plain](https://example.org)');
    expect(cellOf(b.view, 0, 0)).toBe('AB[plain](https://example.org)');
  });

  it('link: when the words are gone nothing is written and the link is offered back', async () => {
    const { a, b } = pair();
    const field = open(a.host, 0, 0);
    field.setSelectionRange(0, 5);
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'K', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    const input = document.querySelector<HTMLInputElement>('.folio-link-pop__input')!;
    bSets(b.view, 0, 0, 'other');
    await settle();
    input.value = 'https://example.org';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    enter(input);
    await settle();
    expect(field.value).toBe('other');
    expect(cellOf(b.view, 0, 0)).toBe('other');
    expect(a.host.querySelector('.folio-editor__toast, [role="status"]')?.textContent ?? document.body.textContent).toContain(t('table.writeLost'));
  });

  it('emoji: the trigger is found again after the cell grew in front of it', async () => {
    const { a, b } = pair();
    const field = open(a.host, 0, 1);
    field.value = '/';
    field.focus();
    field.setSelectionRange(1, 1);
    field.dispatchEvent(new InputEvent('input', { bubbles: true, data: '/' }));
    Array.from(document.querySelectorAll<HTMLButtonElement>('.folio-tablemenu__item')).find((i) => i.textContent?.includes(t('cellSlash.emoji')))!.click();
    await settle();
    bSets(b.view, 0, 1, 'AB/');
    await settle();
    expect(field.value).toBe('AB/');
    const pick = document.querySelector<HTMLElement>('.folio-emoji-picker__cell')!;
    pick.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    await settle();
    expect(field.value).toBe(`AB${pick.textContent}`);
    expect(cellOf(b.view, 0, 1)).toBe(`AB${pick.textContent}`);
  });

  it('status: of two identical badges the clicked one changes, whatever was typed in front', async () => {
    const { a, b } = pair();
    const field = open(a.host, 1, 1);
    click(field.querySelectorAll('.folio-status')[1]);
    const input = document.querySelector<HTMLInputElement>('.folio-status-pop__input')!;
    bSets(b.view, 1, 1, `AB${BADGE} ${BADGE}`);
    await settle();
    expect(field.value).toBe(`AB${BADGE} ${BADGE}`);
    input.value = 'T';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    expect(field.value).toBe(`AB${BADGE} :status[T]{color=red}`);
    expect(cellOf(b.view, 1, 1)).toBe(`AB${BADGE} :status[T]{color=red}`);
  });

  it('image: of two identical pictures the clicked one changes, whatever was typed in front', async () => {
    const { a, b } = pair();
    const field = open(a.host, 1, 0);
    click(field.querySelectorAll('.cm-md-cell-imgbox')[1]);
    const panel = document.querySelector<HTMLElement>('.folio-image-editor')!;
    bSets(b.view, 1, 0, `AB${IMG} ${IMG}`);
    await settle();
    expect(field.value).toBe(`AB${IMG} ${IMG}`);
    panel.querySelector('input')!.value = 'second';
    panel.querySelector<HTMLButtonElement>('.folio-image-editor__save')!.click();
    await settle();
    expect(field.value).toBe(`AB${IMG} ![second](/p.png)`);
    expect(cellOf(b.view, 1, 0)).toBe(`AB${IMG} ![second](/p.png)`);
  });
});
