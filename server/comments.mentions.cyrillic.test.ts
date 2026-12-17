import { describe, expect, it } from 'vitest';
import { parseMentions } from './comments.js';

describe('parseMentions: Cyrillic letters before the @', () => {
  it.each(['привіт@ann', 'ми@ann'])('%s mentions nobody', (text) => {
    expect(parseMentions(text)).toEqual([]);
  });
});
