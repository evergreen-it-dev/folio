import { describe, expect, it } from 'vitest';
import { findMentionTokens } from './mentions.js';

const handles = (text: string) => findMentionTokens(text).map((token) => token.handle);

describe('findMentionTokens', () => {
  it('finds a mention with offsets of the @ and the end of the handle', () => {
    expect(findMentionTokens('ping @ann please')).toEqual([{ from: 5, to: 9, handle: 'ann' }]);
    expect(findMentionTokens('@ann hi')).toEqual([{ from: 0, to: 4, handle: 'ann' }]);
  });

  it('is not a mention in the middle of a word', () => {
    expect(handles('foo@ann')).toEqual([]);
    expect(handles('a+@ann')).toEqual([]);
    expect(handles('text@@ann')).toEqual([]);
  });

  it('is not a mention inside an e-mail address', () => {
    expect(handles('me@host.com')).toEqual([]);
    expect(handles('team.lead@folio.dev')).toEqual([]);
    expect(handles('x-1@y')).toEqual([]);
  });

  it('is a mention after ordinary punctuation', () => {
    expect(handles('(@ann)')).toEqual(['ann']);
    expect(handles('«@ann»')).toEqual(['ann']);
    expect(handles('hello, @ann')).toEqual(['ann']);
  });

  it('treats a handle right after a newline as the start of a line', () => {
    expect(handles('hi\n@ann there')).toEqual(['ann']);
  });

  it('drops trailing punctuation from the handle', () => {
    expect(findMentionTokens('ping @ann.')).toEqual([{ from: 5, to: 9, handle: 'ann' }]);
    expect(findMentionTokens('cc @ann, @bob-smith-')).toEqual([
      { from: 3, to: 7, handle: 'ann' },
      { from: 9, to: 19, handle: 'bob-smith' },
    ]);
  });

  it('keeps dots and hyphens inside a handle', () => {
    expect(findMentionTokens('@bob.smith')).toEqual([{ from: 0, to: 10, handle: 'bob.smith' }]);
    expect(handles('@a-b_c.d')).toEqual(['a-b_c.d']);
  });

  it('lower-cases the handle but keeps the offsets', () => {
    expect(findMentionTokens('@ANN')).toEqual([{ from: 0, to: 4, handle: 'ann' }]);
  });

  it('enforces the handle length bounds after trimming', () => {
    expect(handles('@a')).toEqual([]);
    expect(handles('@a.')).toEqual([]);
    expect(handles('@ab')).toEqual(['ab']);
    expect(handles(`@${'x'.repeat(32)}`)).toEqual(['x'.repeat(32)]);
    expect(handles(`@${'x'.repeat(33)}`)).toEqual([]);
  });

  it('returns several tokens in order', () => {
    expect(handles('@ann and @bob.smith ship it')).toEqual(['ann', 'bob.smith']);
  });

  it('reads a handle that a long run of dots follows at once', () => {
    const started = performance.now();
    expect(handles(`@ann${'.'.repeat(100_000)}x and @bob...`)).toEqual(['bob']);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
