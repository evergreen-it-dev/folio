import { describe, expect, it } from 'vitest';
import { PALETTE_TOKENS, paletteName } from './palette.js';

describe('German palette names', () => {
  it('names every colour, including regional tags', () => {
    for (const token of PALETTE_TOKENS) {
      expect(paletteName(token, 'de')).toMatch(/^[A-ZÄÖÜ][a-zäöüß]+$/);
      expect(paletteName(token, 'DE-at')).toBe(paletteName(token, 'de'));
    }
    expect(paletteName('green', 'de')).toBe('Grün');
    expect(paletteName('teal', 'de')).toBe('Petrol');
    expect(paletteName('pink', 'de')).toBe('Pink');
  });
});
