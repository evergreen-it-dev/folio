// @vitest-environment jsdom
/** The emoji grid from the open cell's slash menu: opens, inserts at the trigger, holds the cell, returns the focus. */
import { history } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cellHeld } from '../cell-hold';
import { t } from '../i18n';
import { livePreview, livePreviewConfig } from '../live-preview';
import { markdownEditorExtensions } from '../markdown-setup';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const DOC = ['# T', '', '| a | b |', '| --- | --- |', '| one | two |', ''].join('\n');
const views: EditorView[] = [];

function mount(): EditorView {
  const view = new EditorView({
    state: EditorState.create({ doc: DOC, extensions: [history(), markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'a/b.md', pageId: 'P1' })] }),
    parent: document.body,
  });
  views.push(view);
  return view;
}
const grid = () => document.querySelector('.folio-emoji-picker');
const cells = () => Array.from(document.querySelectorAll<HTMLElement>('.folio-emoji-picker__cell'));

function openGrid(): HTMLTextAreaElement {
  document.querySelector('[data-row="0"][data-col="0"]')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  const field = document.querySelector<HTMLTextAreaElement>('.cm-md-cellinput')!;
  field.value = '/';
  field.focus();
  field.setSelectionRange(1, 1);
  field.dispatchEvent(new InputEvent('input', { bubbles: true, data: '/' }));
  const items = Array.from(document.querySelectorAll<HTMLButtonElement>('.folio-tablemenu__item'));
  items.find((i) => i.textContent?.includes(t('cellSlash.emoji')))!.click();
  return field;
}

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  document.body.innerHTML = '';
});

describe.each([['on', '1'], ['off', '0']])('with live-write %s', (_name, flag) => {
  beforeEach(() => localStorage.setItem('folio:flag:tableLiveWrite', flag));

  it('the cell slash has an Emoji entry that replaces the slash with the picked emoji', () => {
    const view = mount();
    const field = openGrid();
    expect(grid()).not.toBeNull();
    expect(field.value).toBe('/'); // the trigger stays until the grid is answered
    expect(cellHeld(field)).toBe(true);
    field.dispatchEvent(new FocusEvent('blur')); // the cell stays open under the grid
    expect(document.querySelector('.cm-md-cellinput')).toBe(field);
    const pick = cells()[0];
    pick.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    expect(grid()).toBeNull();
    expect(field.value).toBe(pick.textContent);
    expect(cellHeld(field)).toBe(false);
    expect(document.activeElement).toBe(field);
    expect(field.selectionStart).toBe(field.value.length);
    field.dispatchEvent(new FocusEvent('blur'));
    expect(view.state.doc.toString()).toMatch(new RegExp(`\\| ${pick.textContent}\\s+\\| two \\|`));
  });

  it('Escape closes the grid, leaves the cell empty of the slash and open with the focus', () => {
    mount();
    const field = openGrid();
    document.querySelector<HTMLInputElement>('.folio-emoji-picker__search')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(grid()).toBeNull();
    expect(field.value).toBe('');
    expect(document.activeElement).toBe(field);
  });
});
