// @vitest-environment jsdom
/** The one hold that keeps an open table cell open while a popover is up (cell-hold.ts). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cellHeld, holdCell } from './cell-hold';

function fakeField(): HTMLTextAreaElement {
  const el = document.createElement('div');
  el.tabIndex = 0;
  let from = 0;
  let to = 0;
  Object.defineProperty(el, 'selectionStart', { get: () => from });
  Object.defineProperty(el, 'selectionEnd', { get: () => to });
  (el as unknown as HTMLTextAreaElement).setSelectionRange = (a: number, b: number) => {
    from = a;
    to = b;
  };
  document.body.appendChild(el);
  return el as unknown as HTMLTextAreaElement;
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe('holdCell', () => {
  it('is held until released, once, and nested holds count', () => {
    const field = fakeField();
    const a = holdCell(field);
    const b = holdCell(field);
    expect(cellHeld(field)).toBe(true);
    a();
    a();
    expect(cellHeld(field)).toBe(true);
    b();
    expect(cellHeld(field)).toBe(false);
  });

  it('restore gives the focus back with the caret where it was', () => {
    const field = fakeField();
    field.setSelectionRange(3, 5);
    const release = holdCell(field);
    const other = document.createElement('input');
    document.body.appendChild(other);
    other.focus();
    release('restore');
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([3, 5]);
  });

  it('leave serves the held blur unless the press landed back in the cell', () => {
    vi.useFakeTimers();
    const field = fakeField();
    const blur = vi.fn();
    field.addEventListener('blur', blur);
    holdCell(field)('leave');
    vi.runAllTimers();
    expect(blur).toHaveBeenCalledTimes(1);

    field.focus();
    blur.mockClear();
    holdCell(field)('leave');
    vi.runAllTimers();
    expect(blur).not.toHaveBeenCalled();
  });

  it('a cell closed remotely meanwhile gives the focus to the editor content', () => {
    const content = document.createElement('div');
    content.className = 'cm-content';
    content.tabIndex = 0;
    const field = fakeField();
    content.appendChild(field);
    document.body.appendChild(content);
    const release = holdCell(field);
    field.remove();
    release('restore');
    expect(document.activeElement).toBe(content);
  });
});
