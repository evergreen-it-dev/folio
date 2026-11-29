// @vitest-environment jsdom
/** Escape on a menu (the table's width/add/row menus) gives focus back to where it was. */
import { afterEach, describe, expect, it } from 'vitest';
import { openMenu } from './popup-menu';

afterEach(() => document.body.replaceChildren());

describe('openMenu and Escape', () => {
  it('returns focus to the element that had it, so typing goes on there', () => {
    const editor = document.createElement('div');
    editor.tabIndex = 0;
    document.body.appendChild(editor);
    editor.focus();
    openMenu({ x: 0, y: 0, ariaLabel: 'menu', items: [{ label: 'One', onSelect: () => {} }] });
    const item = document.querySelector<HTMLButtonElement>('.folio-tablemenu__item')!;
    expect(document.activeElement).toBe(item);
    item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(document.querySelector('.folio-tablemenu')).toBeNull();
    expect(document.activeElement).toBe(editor);
  });

  it('falls back to the editor when focus was on the page or on the button that opened it', () => {
    const editor = document.createElement('div');
    editor.tabIndex = 0;
    const opener = document.createElement('button');
    document.body.append(editor, opener);
    for (const before of [null, opener]) {
      if (before) before.focus();
      else (document.activeElement as HTMLElement | null)?.blur();
      openMenu({ x: 0, y: 0, ariaLabel: 'menu', returnFocusTo: editor, items: [{ label: 'One', onSelect: () => {} }] });
      const item = document.querySelector<HTMLButtonElement>('.folio-tablemenu__item')!;
      item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(editor);
    }
  });
});
