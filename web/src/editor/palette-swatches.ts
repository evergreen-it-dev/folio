/**
 * THE swatch row of the shared palette (shared/palette.ts), used by all three colour pickers: the text
 * highlight's, the status badge's and the callout's. One look — small rounded squares in a single row, the
 * current one ringed, and an optional first/last swatch for «none» (a red diagonal) or «default» (dashed).
 * What differs is only the colour a swatch is filled with (`use`: the highlight background, the badge fill or
 * the callout stripe), which the stylesheet takes from the palette.
 *
 * It builds plain DOM. Inside a popup menu the buttons join the menu's keyboard order through `register`
 * (popup-menu.ts `MenuCustomApi`); elsewhere (the status popover) `onPick` is wired straight to the click.
 */
import { PALETTE_TOKENS, paletteName, type PaletteToken } from '@shared/palette';
import i18next from 'i18next';

export type SwatchUse = 'highlight' | 'status' | 'callout';
/** What a pick can be: a palette token, or the extra swatch. */
export type SwatchChoice = PaletteToken | 'none';

export interface PaletteSwatchesOptions {
  use: SwatchUse;
  /** The group's accessible name. */
  label: string;
  /** The extra swatch: `none` (red diagonal, a highlight) or `default` (dashed, a callout's own colour). */
  extra?: { kind: 'none' | 'default'; label: string; position?: 'start' | 'end' };
  current: SwatchChoice | null | undefined;
  onPick(choice: SwatchChoice): void;
  /** Menu hosts: adds the button to the menu's keyboard order. Without it the click calls `onPick` itself. */
  register?(button: HTMLButtonElement, onSelect: () => void, options?: { keepOpen?: boolean }): void;
  /** Keep a popup open after a pick (menus only). */
  keepOpen?: boolean;
}

export interface PaletteSwatches {
  el: HTMLElement;
  setCurrent(current: SwatchChoice | null | undefined): void;
}

export function buildPaletteSwatches(options: PaletteSwatchesOptions): PaletteSwatches {
  const el = document.createElement('div');
  el.className = 'folio-swatches';
  el.setAttribute('role', 'radiogroup');
  el.setAttribute('aria-label', options.label);
  const buttons = new Map<SwatchChoice, HTMLButtonElement>();

  const make = (choice: SwatchChoice, label: string, className: string): HTMLButtonElement => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `folio-swatch ${className}`;
    button.dataset.use = options.use;
    button.dataset.color = choice === 'none' ? '' : choice;
    button.title = label;
    button.setAttribute('role', 'radio');
    button.setAttribute('aria-label', label);
    const pick = () => options.onPick(choice);
    if (options.register) options.register(button, pick, { keepOpen: options.keepOpen });
    else {
      // Keeps a text field's focus (and its IME state) through a click.
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', (event) => {
        event.preventDefault();
        pick();
      });
    }
    buttons.set(choice, button);
    return button;
  };

  const extra = options.extra
    ? make('none', options.extra.label, options.extra.kind === 'none' ? 'folio-swatch--none' : 'folio-swatch--default')
    : null;
  if (extra && options.extra?.position !== 'end') el.appendChild(extra);
  for (const token of PALETTE_TOKENS) el.appendChild(make(token, paletteName(token, i18next.language), `folio-swatch--${token}`));
  if (extra && options.extra?.position === 'end') el.appendChild(extra);

  const setCurrent = (current: SwatchChoice | null | undefined) => {
    for (const [choice, button] of buttons) {
      const on = choice === current;
      button.setAttribute('aria-checked', String(on));
      button.dataset.selected = on ? 'true' : 'false';
    }
  };
  setCurrent(options.current);
  return { el, setCurrent };
}
