import { describe, expect, it } from 'vitest';
import { findMentionTokens } from './mentions.js';

const handles = (text: string) => findMentionTokens(text).map((token) => token.handle);

describe('findMentionTokens: Cyrillic letters', () => {
  it('is not a mention in the middle of a Cyrillic word', () => {
    expect(handles('привіт@ann')).toEqual([]);
    expect(handles('ми@ann')).toEqual([]);
  });
});
