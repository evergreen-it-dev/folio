import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveHighlightColor, HIGHLIGHT_COLORS } from './highlight.js';
import { CALLOUT_COLORS, matchCalloutMarker } from './ofm/callout.js';
import { PALETTE, PALETTE_NAMES, PALETTE_TOKENS, hexToRgb, paletteName, resolvePaletteToken } from './palette.js';
import { STATUS_COLORS, STATUS_PALETTE, resolveStatusColor, serializeStatus } from './status.js';

const css = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('the shared palette', () => {
  it('is one list, in one order, for callouts, status badges and highlights', () => {
    expect(PALETTE_TOKENS.length).toBe(11);
    expect([...CALLOUT_COLORS]).toEqual([...PALETTE_TOKENS]);
    expect([...STATUS_COLORS]).toEqual([...PALETTE_TOKENS]);
    expect([...HIGHLIGHT_COLORS]).toEqual([...PALETTE_TOKENS]);
  });

  it('keeps older spellings rendering: gray is grey, cyan is teal', () => {
    expect(resolvePaletteToken('gray')).toBe('grey');
    expect(resolvePaletteToken('Cyan')).toBe('teal');
    expect(resolvePaletteToken('magenta')).toBeNull();
    expect(resolveHighlightColor('gray')).toBe('grey');
    expect(resolveHighlightColor('cyan')).toBe('teal');
    expect(resolveHighlightColor('nonsense')).toBe('yellow');
    expect(resolveStatusColor('cyan')).toBe('teal');
    expect(resolveStatusColor('gray')).toBe('grey');
    expect(matchCalloutMarker('[!note|cyan]')).toMatchObject({ color: 'teal' });
  });

  it('takes a name that every object inherits for an unknown colour', () => {
    for (const name of Object.getOwnPropertyNames(Object.prototype)) {
      expect(resolvePaletteToken(name), name).toBeNull();
      expect(resolveStatusColor(name), name).toBe('grey');
      expect(resolveHighlightColor(name), name).toBe('yellow');
      expect(matchCalloutMarker(`[!note|${name}]`), name).toMatchObject({ color: null });
    }
  });

  it('writes the token that was picked', () => {
    expect(serializeStatus('Hold', 'indigo')).toBe(':status[Hold]{color=indigo}');
    expect(serializeStatus('Hold', 'grey')).toBe(':status[Hold]');
  });

  it('names every token in both languages', () => {
    for (const token of PALETTE_TOKENS) {
      expect(PALETTE_NAMES[token].en).toBeTruthy();
      expect(PALETTE_NAMES[token].uk).toBeTruthy();
    }
    expect(paletteName('teal', 'uk-UA')).toBe('Бірюзовий');
    expect(paletteName('teal', 'it')).toBe('Teal');
  });

  it('feeds the export palette (PDF / DOCX) from the same values', () => {
    for (const token of PALETTE_TOKENS) expect(STATUS_PALETTE[token]).toEqual(PALETTE[token].light.badge);
  });

  it('is what the stylesheets say (a drifted value fails here)', () => {
    const reading = css('web/src/markdown/markdown.css');
    const status = css('web/src/markdown/status.css');
    const editor = css('web/src/editor/editor.css');
    for (const token of PALETTE_TOKENS) {
      for (const mode of ['light', 'dark'] as const) {
        const v = PALETTE[token][mode];
        const [r, g, b] = hexToRgb(v.callout.accent);
        expect(reading, `${token} ${mode} callout`).toContain(`--alert-accent: ${v.callout.accent}; --alert-bg: rgba(${r}, ${g}, ${b}, ${v.callout.tintAlpha})`);
        expect(reading, `${token} ${mode} highlight`).toContain(`mark.folio-hl-${token} { background-color: ${v.highlight}; }`);
        expect(status, `${token} ${mode} badge`).toContain(`.folio-status--${token} { --folio-status-bg: ${v.badge.bg}; --folio-status-fg: ${v.badge.fg}; }`);
        expect(editor, `${token} ${mode} mark`).toContain(`.folio-editor .cm-md-mark--${token} { background: ${v.highlight}; }`);
        expect(editor, `${token} ${mode} swatch`).toContain(`--sw-hl: ${v.highlight}; --sw-badge: ${v.badge.bg}; --sw-accent: ${v.callout.accent};`);
        expect(editor, `${token} ${mode} callout`).toContain(`--folio-ed-callout: ${v.callout.accent};`);
      }
    }
  });
});
