// @vitest-environment jsdom
import { PALETTE_TOKENS } from '@shared/palette';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPaletteSwatches, type SwatchUse } from './palette-swatches';

afterEach(() => document.body.replaceChildren());

const order = (use: SwatchUse) => {
  const { el } = buildPaletteSwatches({ use, label: use, current: null, onPick: () => undefined });
  return [...el.querySelectorAll<HTMLElement>('.folio-swatch')].map((b) => b.dataset.color);
};

describe('the shared swatch row', () => {
  it('draws the same eleven swatches in the same order for highlight, status and callout', () => {
    expect(order('highlight')).toEqual([...PALETTE_TOKENS]);
    expect(order('status')).toEqual(order('highlight'));
    expect(order('callout')).toEqual(order('highlight'));
  });

  it('marks the current swatch, names every swatch, and picks on click', () => {
    const onPick = vi.fn();
    const row = buildPaletteSwatches({
      use: 'highlight',
      label: 'Highlight colour',
      extra: { kind: 'none', label: 'No highlight', position: 'end' },
      current: 'teal',
      onPick,
    });
    document.body.append(row.el);
    const all = [...row.el.querySelectorAll<HTMLButtonElement>('.folio-swatch')];
    expect(all.length).toBe(12);
    expect(all.at(-1)!.classList.contains('folio-swatch--none')).toBe(true);
    expect(all.every((b) => b.getAttribute('aria-label'))).toBe(true);
    expect(row.el.querySelector('[data-selected="true"]')!.getAttribute('aria-label')).toBe('Teal');
    row.el.querySelector<HTMLButtonElement>('[data-color="pink"]')!.click();
    expect(onPick).toHaveBeenCalledWith('pink');
    row.setCurrent('none');
    expect(row.el.querySelector('[data-selected="true"]')!.getAttribute('aria-label')).toBe('No highlight');
  });

  it('hands its buttons to a host menu instead of wiring clicks itself', () => {
    const register = vi.fn();
    buildPaletteSwatches({ use: 'callout', label: 'c', current: null, onPick: () => undefined, register });
    expect(register).toHaveBeenCalledTimes(11);
  });
});
