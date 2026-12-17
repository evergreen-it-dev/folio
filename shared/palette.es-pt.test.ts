import { describe, expect, it } from 'vitest';
import { PALETTE_TOKENS, paletteName } from './palette.js';

describe('Spanish and Brazilian Portuguese palette names', () => {
  it('names every colour in both languages, including regional tags', () => {
    for (const token of PALETTE_TOKENS) {
      expect(paletteName(token, 'es')).toMatch(/[a-z\u00e1\u00e9\u00ed\u00f3\u00fa\u00f1]/i);
      expect(paletteName(token, 'ES-mx')).toBe(paletteName(token, 'es'));
      expect(paletteName(token, 'pt')).toMatch(/[a-z\u00e1\u00e9\u00ed\u00f3\u00fa\u00e7]/i);
      expect(paletteName(token, 'PT-br')).toBe(paletteName(token, 'pt'));
    }
    expect(paletteName('teal', 'es')).toBe('Verde azulado');
    expect(paletteName('teal', 'pt')).toBe('Azul-petr\u00f3leo');
  });

  it('names every colour in French, including regional tags', () => {
    for (const token of PALETTE_TOKENS) {
      expect(paletteName(token, 'fr')).toMatch(/[a-z\u00e9]/i);
      expect(paletteName(token, 'FR-fr')).toBe(paletteName(token, 'fr'));
      expect(paletteName(token, 'fr-CA')).toBe(paletteName(token, 'fr'));
    }
    expect(paletteName('teal', 'fr')).toBe('Sarcelle');
  });
});
