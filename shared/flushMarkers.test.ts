import { describe, expect, it } from 'vitest';
import { wrapFlush } from './flushMarkers';

describe('wrapFlush', () => {
  it('moves edge whitespace outside the markers', () => {
    expect(wrapFlush('**', 'Global questions ')).toBe('**Global questions** ');
    expect(wrapFlush('**', ' text')).toBe(' **text**');
    expect(wrapFlush('*', ' a ')).toBe(' *a* ');
    expect(wrapFlush('~~', 'a ')).toBe('~~a~~ ');
    expect(wrapFlush('`', 'x \n')).toBe('`x` \n');
  });
  it('leaves tight text and inner spaces alone', () => {
    expect(wrapFlush('**', 'a b')).toBe('**a b**');
  });
  it('does not wrap blank content', () => {
    expect(wrapFlush('**', '  ')).toBe('  ');
    expect(wrapFlush('**', '')).toBe('');
  });
});
