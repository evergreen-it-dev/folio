// @vitest-environment jsdom
/**
 * Editing a link from an open table cell: ⇧⌘K in the cell opens the link popover, and the hover card of a
 * link in an open cell (and in the text) has Edit and Remove. Live-write on and off.
 */
import { history } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { editorServicesFacet } from '../editor-services';
import { livePreview, livePreviewConfig } from '../live-preview';
import { clearPreviewCache, clearWikilinkPreviewCache, linkPreview } from '../link-preview';
import { markdownEditorExtensions } from '../markdown-setup';
import { clearPageIndex } from '../page-index';
import { clearFolioLinkIndex } from '../../markdown/folioLinkIndex';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const CTX = { space: 'eng', pagePath: 'a/b.md', pageId: 'P1' };
const DOC = ['# T', '', '| a | b |', '| --- | --- |', '| see [site](https://example.com/x) now | plain words |', '', 'Text [out](https://example.net/t) end.', ''].join('\n');
const views: EditorView[] = [];

function mount(): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc: DOC,
      extensions: [history(), markdownEditorExtensions(), livePreview, livePreviewConfig(true, CTX), linkPreview(), editorServicesFacet.of({ openMermaidEditor() {}, createChildPage: async () => null, openPage: vi.fn() })],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const popover = () => document.querySelector('.folio-link-pop');
const input = () => document.querySelector<HTMLInputElement>('.folio-link-pop__input')!;
const card = () => document.querySelector<HTMLElement>('.cm-folio-preview');
const cardButton = (label: string) => card()!.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const text = (v: EditorView) => v.state.doc.toString();
const flush = () => vi.advanceTimersByTimeAsync(30);

function openCell(col: number): HTMLTextAreaElement {
  document.querySelector(`[data-row="0"][data-col="${col}"]`)!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  return document.querySelector<HTMLTextAreaElement>('.cm-md-cellinput')!;
}
const shiftK = (field: HTMLElement) =>
  field.dispatchEvent(new KeyboardEvent('keydown', { key: 'K', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
const hover = async (el: Element) => {
  el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 5, clientY: 5 }));
  await vi.advanceTimersByTimeAsync(450);
};

beforeEach(() => {
  vi.useFakeTimers();
  clearPreviewCache();
  clearWikilinkPreviewCache();
  clearPageIndex();
  clearFolioLinkIndex();
  vi.stubGlobal('fetch', async () => ({ ok: false, status: 404, json: async () => ({}) }));
});
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe.each([['on', '1'], ['off', '0']])('with live-write %s', (_name, flag) => {
  beforeEach(() => localStorage.setItem('folio:flag:tableLiveWrite', flag));

  it('⇧⌘K over the selected words of a cell opens the popover and writes the link into the cell', async () => {
    const view = mount();
    const field = openCell(1);
    field.setSelectionRange(0, 5);
    shiftK(field);
    expect(popover()).not.toBeNull();
    field.dispatchEvent(new FocusEvent('blur')); // the cell must stay open under the popover
    expect(document.querySelector('.cm-md-cellinput')).toBe(field);
    input().value = 'https://example.org';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flush();
    expect(field.value).toBe('[plain](https://example.org) words');
    expect(document.activeElement).toBe(field);
    field.dispatchEvent(new FocusEvent('blur'));
    expect(text(view)).toContain('| [plain](https://example.org) words |');
  });

  it('⇧⌘K with the caret inside an existing link retargets it, Esc changes nothing', async () => {
    const view = mount();
    const field = openCell(0);
    const at = field.value.indexOf('site') + 2;
    field.setSelectionRange(at, at);
    shiftK(field);
    expect(input().value).toBe('https://example.com/x');
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(popover()).toBeNull();
    expect(field.value).toBe('see [site](https://example.com/x) now');
    shiftK(field);
    input().value = 'https://example.com/y';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flush();
    expect(field.value).toBe('see [site](https://example.com/y) now');
    field.dispatchEvent(new FocusEvent('blur'));
    expect(text(view)).toContain('see [site](https://example.com/y) now');
  });

  it('the card of a link in an open cell has Edit and Remove; Remove keeps the label', async () => {
    const view = mount();
    const field = openCell(0);
    await hover(field.querySelector('.cm-md-link')!);
    expect(cardButton('Edit link')).not.toBeNull();
    cardButton('Remove link')!.click();
    expect(field.value).toBe('see site now');
    expect(card()).toBeNull();
    field.dispatchEvent(new FocusEvent('blur'));
    expect(text(view)).toContain('| see site now |');
    expect(text(view)).not.toContain('example.com/x');
  });

  it('Edit on the card opens the popover on that link', async () => {
    const view = mount();
    const field = openCell(0);
    await hover(field.querySelector('.cm-md-link')!);
    cardButton('Edit link')!.click();
    expect(card()).toBeNull();
    expect(input().value).toBe('https://example.com/x');
    input().value = 'https://example.com/z';
    input().dispatchEvent(new Event('input', { bubbles: true }));
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await flush();
    expect(field.value).toBe('see [site](https://example.com/z) now');
    field.dispatchEvent(new FocusEvent('blur'));
    expect(text(view)).toContain('[site](https://example.com/z)');
  });
});

describe('the card elsewhere', () => {
  it('a closed cell card has no Edit or Remove', async () => {
    mount();
    await hover(document.querySelector('[data-row="0"][data-col="0"] .cm-md-link')!);
    expect(card()).not.toBeNull();
    expect(cardButton('Edit link')).toBeNull();
  });

  it('a link in the text: Remove keeps the label, Edit opens the popover on the link', async () => {
    const view = mount();
    const at = DOC.indexOf('out]') + 1;
    const hit = (el: Element) => el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 5, clientY: 5 }));
    vi.spyOn(view, 'posAtCoords').mockReturnValue(at);
    vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 0, right: 10, top: 0, bottom: 10 });
    vi.spyOn(view, 'coordsForChar').mockReturnValue({ left: 0, right: 10, top: 0, bottom: 10 });
    const line = Array.from(view.contentDOM.querySelectorAll('.cm-line')).find((l) => l.textContent?.startsWith('Text'))!;
    hit(line);
    await vi.advanceTimersByTimeAsync(450);
    cardButton('Edit link')!.click();
    expect(input().value).toBe('https://example.net/t');
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(text(view)).toBe(DOC);
    hit(line);
    await vi.advanceTimersByTimeAsync(450);
    const dispatch = vi.spyOn(view, 'dispatch');
    cardButton('Remove link')!.click();
    expect(text(view)).toBe(DOC.replace('[out](https://example.net/t)', 'out'));
    expect(dispatch.mock.calls.some(([spec]) => (spec as { userEvent?: string }).userEvent === 'delete')).toBe(true);
  });
});
