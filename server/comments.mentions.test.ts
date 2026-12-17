import { describe, expect, it } from 'vitest';
import { parseMentions } from './comments.js';

describe('parseMentions', () => {
  it('finds mentions by the rules the interface draws them by', () => {
    expect(parseMentions('(@ann)')).toEqual(['ann']);
    expect(parseMentions('hi @Bob, and @al.ice. @bob')).toEqual(['bob', 'al.ice']);
  });

  it.each(['a+@ann', 'me@host.com', 'x_@ann'])('%s mentions nobody', (text) => {
    expect(parseMentions(text)).toEqual([]);
  });

  it('ignores a one-character or an over-long handle (a username is 2 to 32 characters)', () => {
    expect(parseMentions(`@a @${'b'.repeat(33)}`)).toEqual([]);
  });
});
