import { describe, expect, it } from 'vitest';
import { PALETTE_TOKENS, paletteName } from './palette.js';

describe('Japanese palette names', () => {
  it('names every colour in Japanese, including regional tags', () => {
    for (const token of PALETTE_TOKENS) {
      expect(paletteName(token, 'ja')).toMatch(/[\u30a0-\u30ff]/);
      expect(paletteName(token, 'JA-jp')).toBe(paletteName(token, 'ja'));
    }
    expect(paletteName('teal', 'ja')).toBe('ティール');
  });
});
