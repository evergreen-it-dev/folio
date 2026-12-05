// @vitest-environment jsdom
/**
 * The image panel of an open table cell (ui/cell-image.ts): what the cell's click on a picture asks for, written
 * back over the picture's range; % sizes drawn like the page text draws them. Live-write on and off.
 */
import { history } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cellHeld } from '../cell-hold';
import { livePreview, livePreviewConfig } from '../live-preview';
import { markdownEditorExtensions } from '../markdown-setup';
import { CELL_IMAGE_EVENT, type CellImageDetail } from './ui/cell-image';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const DOC = ['# T', '', '| a | b |', '| --- | --- |', '| x ![pic](/p.png) y | <img src="/q.png" alt="q" width="50%"> |', ''].join('\n');
const views: EditorView[] = [];

function mount(): EditorView {
  const view = new EditorView({
    state: EditorState.create({ doc: DOC, extensions: [history(), markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'a/b.md', pageId: 'P1' })] }),
    parent: document.body,
  });
  views.push(view);
  return view;
}
const panel = () => document.querySelector<HTMLElement>('.folio-image-editor');
const btn = (cls: string) => panel()!.querySelector<HTMLButtonElement>(`.${cls}`)!;
const text = (v: EditorView) => v.state.doc.toString();

function openCell(col: number): HTMLTextAreaElement {
  document.querySelector(`[data-row="0"][data-col="${col}"]`)!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  return document.querySelector<HTMLTextAreaElement>('.cm-md-cellinput')!;
}
/** What cell-field.ts sends when a picture is clicked. */
function clickPicture(field: HTMLTextAreaElement, revealed = { called: false }): boolean {
  const box = field.querySelector<HTMLElement>('.cm-md-cell-imgbox')!;
  const source = box.dataset.imageSource!;
  const from = field.value.indexOf(source);
  const event = new CustomEvent<CellImageDetail>(CELL_IMAGE_EVENT, {
    cancelable: true,
    detail: { box, source, from, to: from + source.length, reveal: () => { revealed.called = true; } },
  });
  field.dispatchEvent(event);
  return event.defaultPrevented;
}

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  document.body.innerHTML = '';
});

describe.each([['on', '1'], ['off', '0']])('with live-write %s', (_name, flag) => {
  beforeEach(() => localStorage.setItem('folio:flag:tableLiveWrite', flag));

  it('opens the panel on the picture and keeps the cell open; Save writes the size over the picture only', () => {
    const view = mount();
    const field = openCell(0);
    expect(clickPicture(field)).toBe(true);
    expect(panel()).not.toBeNull();
    expect(panel()!.querySelector('input')!.value).toBe('pic');
    expect(cellHeld(field)).toBe(true);
    field.dispatchEvent(new FocusEvent('blur'));
    expect(document.querySelector('.cm-md-cellinput')).toBe(field);
    panel()!.querySelector('input')!.value = 'new alt';
    panel()!.querySelector('select')!.value = '75%';
    btn('folio-image-editor__save').click();
    expect(field.value).toBe('x <img src="/p.png" alt="new alt" width="75%"> y');
    expect(cellHeld(field)).toBe(false);
    expect(document.activeElement).toBe(field);
    field.dispatchEvent(new FocusEvent('blur'));
    expect(text(view)).toContain('| x <img src="/p.png" alt="new alt" width="75%"> y |');
  });

  it('Delete takes the picture out of the cell and nothing else', () => {
    const view = mount();
    const field = openCell(0);
    clickPicture(field);
    btn('folio-image-editor__delete').click();
    expect(field.value).toBe('x  y');
    field.dispatchEvent(new FocusEvent('blur'));
    expect(text(view)).toMatch(/\| x {1,2}y\s+\|/);
  });

  it('Escape changes nothing and returns the focus; the Markdown button reveals the source', () => {
    mount();
    const field = openCell(0);
    clickPicture(field);
    panel()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(panel()).toBeNull();
    expect(field.value).toBe('x ![pic](/p.png) y');
    expect(document.activeElement).toBe(field);
    const revealed = { called: false };
    clickPicture(field, revealed);
    btn('folio-image-editor__extra').click();
    expect(panel()).toBeNull();
    expect(revealed.called).toBe(true);
    expect(document.activeElement).toBe(field);
  });

  it('finds the picture again when the cell changed while the panel was up', () => {
    mount();
    const field = openCell(0);
    clickPicture(field);
    field.setRangeText('>>> ', 0, 0, 'end');
    panel()!.querySelector('select')!.value = '25%';
    btn('folio-image-editor__save').click();
    expect(field.value).toBe('>>> x <img src="/p.png" alt="pic" width="25%"> y');
  });
});

describe('the click itself', () => {
  const click = (el: Element, init: MouseEventInit = {}) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }));

  it('a plain click on a picture opens the panel and keeps the picture', () => {
    mount();
    const field = openCell(0);
    click(field.querySelector('.cm-md-cell-imgbox')!);
    expect(panel()).not.toBeNull();
    expect(field.querySelector('.cm-md-cell-imgbox')).not.toBeNull();
    expect(field.querySelector('.cm-md-cell-imgsrc')).toBeNull();
  });

  it('Shift, Cmd and Ctrl clicks do nothing: no panel, no Markdown', () => {
    mount();
    const field = openCell(0);
    for (const init of [{ shiftKey: true }, { metaKey: true }, { ctrlKey: true }]) {
      click(field.querySelector('.cm-md-cell-imgbox')!, init);
      expect(panel()).toBeNull();
      expect(field.querySelector('.cm-md-cell-imgbox')).not.toBeNull();
    }
  });

  it('Alt+click shows the Markdown instead, and the panel\'s Markdown button does the same', () => {
    mount();
    const field = openCell(0);
    click(field.querySelector('.cm-md-cell-imgbox')!, { altKey: true });
    expect(panel()).toBeNull();
    expect(field.querySelector('.cm-md-cell-imgbox')).toBeNull();
    expect(field.textContent).toContain('![pic](/p.png)');
    field.value = field.value; // redraw: the picture is back
    click(field.querySelector('.cm-md-cell-imgbox')!);
    btn('folio-image-editor__extra').click();
    expect(panel()).toBeNull();
    expect(field.textContent).toContain('![pic](/p.png)');
    expect(document.activeElement).toBe(field);
  });
});

describe('sizes in the grid', () => {
  it('a % width is drawn as a share of the cell, px as before', () => {
    mount();
    const img = document.querySelector<HTMLImageElement>('[data-row="0"][data-col="1"] img.cm-md-cell-img')!;
    expect(img.style.width).toBe('50%');
  });
});
