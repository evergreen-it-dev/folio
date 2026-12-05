// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompareTray, INTRO_MS } from './CompareTray';
import { CompareContext, type CompareStore } from './compareContext';
import type { CompareItem } from './compareList';

const item = (n: number): CompareItem => ({ pageId: `p${n}`, space: 'docs', title: `Page ${n}` });

function store(items: CompareItem[]): CompareStore {
  return { items, add: () => 'added', remove: () => {}, clear: () => {}, has: () => false } as unknown as CompareStore;
}

function tree(items: CompareItem[]) {
  return (
    <MemoryRouter>
      <CompareContext.Provider value={store(items)}>
        <CompareTray />
      </CompareContext.Provider>
    </MemoryRouter>
  );
}

const chip = (root: HTMLElement) => root.querySelector<HTMLElement>('.folio-compare-chip');

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('compare tray announcement', () => {
  it('shows the intro state when the first page is added, and clears it after the timeout', () => {
    const { container, rerender } = render(tree([]));
    expect(chip(container)).toBeNull();
    rerender(tree([item(1)]));
    expect(chip(container)?.dataset.intro).toBe('true');
    act(() => void vi.advanceTimersByTime(INTRO_MS - 10));
    expect(chip(container)?.dataset.intro).toBe('true');
    act(() => void vi.advanceTimersByTime(20));
    expect(chip(container)?.dataset.intro).toBeUndefined();
  });

  it('does not announce a list restored on load', () => {
    const { container } = render(tree([item(1)]));
    expect(chip(container)?.dataset.intro).toBeUndefined();
    expect(chip(container)?.dataset.pulse).toBeUndefined();
  });

  it('pulses for each page added afterwards, alternating so the animation restarts', () => {
    const { container, rerender } = render(tree([item(1)]));
    rerender(tree([item(1), item(2)]));
    const first = chip(container)?.dataset.pulse;
    expect(first).toBeDefined();
    rerender(tree([item(1), item(2), item(3)]));
    const second = chip(container)?.dataset.pulse;
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    // Removing a page is not an announcement.
    rerender(tree([item(1), item(2)]));
    expect(chip(container)?.dataset.pulse).toBe(second);
  });
});

describe('compare tray clear button', () => {
  it('clears the list from the chip without opening the popover', () => {
    const clear = vi.fn();
    const onClick = vi.fn();
    const withClear = { ...store([item(1), item(2)]), clear } as unknown as CompareStore;
    const { getByRole, queryByRole } = render(
      <MemoryRouter>
        <CompareContext.Provider value={withClear}>
          <div onClick={onClick}>
            <CompareTray />
          </div>
        </CompareContext.Provider>
      </MemoryRouter>,
    );
    const button = getByRole('button', { name: 'Clear' });
    expect(button.getAttribute('title')).toBe('Clear');
    act(() => button.click());
    expect(clear).toHaveBeenCalledTimes(1);
    expect(onClick).not.toHaveBeenCalled();
    expect(queryByRole('dialog')).toBeNull();
  });
});
