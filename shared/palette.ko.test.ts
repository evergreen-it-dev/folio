import { describe, expect, it } from 'vitest';
import { PALETTE_TOKENS, paletteName } from './palette.js';

describe('Korean palette names', () => {
  it('names every colour in Korean, including regional tags', () => {
    for (const token of PALETTE_TOKENS) {
      expect(paletteName(token, 'ko')).toMatch(/[가-힣]/);
      expect(paletteName(token, 'KO-kr')).toBe(paletteName(token, 'ko'));
    }
    expect(paletteName('teal', 'ko')).toBe('청록색');
  });
});
