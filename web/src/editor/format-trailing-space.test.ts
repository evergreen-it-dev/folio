import { describe, expect, it } from 'vitest';
import { applyFormatEdit, inlineFormatEdit } from './format';

describe('bold over a selection that carries a trailing or leading space', () => {
  it('keeps the markers flush (double-click selections include the space)', () => {
    const text = 'Global questions discussion here';
    const from = 0;
    const to = 'Global questions '.length;
    expect(applyFormatEdit(text, inlineFormatEdit(text, from, to, 'bold'))).toBe('**Global questions** discussion here');
    expect(applyFormatEdit(' a b', inlineFormatEdit(' a b', 0, 3, 'italic'))).toBe(' *a* b');
  });
});
