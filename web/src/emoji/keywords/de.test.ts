import { describe, expect, it } from 'vitest';
import { EMOJI_CATEGORIES, EMOJI_GRID, filterEmoji } from '../names';
import keywords from './de';

const GERMAN = /[a-zäöüß]/i;

describe('German emoji keywords', () => {
  it('names every emoji and category in German', () => {
    expect(Object.keys(keywords.emoji).sort()).toEqual([...EMOJI_GRID].sort());
    for (const emoji of EMOJI_GRID) expect(keywords.emoji[emoji]).toMatch(GERMAN);
    for (const category of EMOJI_CATEGORIES) expect(keywords.categories[category.key]).toMatch(GERMAN);
  });

  it.each([
    ['arbeit', '📄'], ['gesichter', '😀'], ['gesten', '👋'], ['tiere', '🐶'],
    ['essen', '🍕'], ['sport', '⚽'], ['reisen', '🚗'], ['symbole', '🔴'],
    ['rakete', '🚀'], ['katze', '🐱'], ['häkchen', '✅'], ['haekchen', '✅'], ['hakchen', '✅'],
    ['HEISSGETRÄNK', '☕'], ['HEISSGETRÄNK', '🍵'], ['pink', '🌸'], ['rosa', '🌸'],
    ['fußball', '⚽'], ['fussball', '⚽'], ['glühbirne', '💡'], ['gluehbirne', '💡'],
  ])('finds the German keyword %s', (query, emoji) => {
    expect(filterEmoji(query, EMOJI_GRID)).toContain(emoji);
  });

  it('retains literal emoji and English searches', () => {
    expect(filterEmoji('🚀', EMOJI_GRID)).toContain('🚀');
    expect(filterEmoji('rocket', EMOJI_GRID)).toContain('🚀');
    expect(filterEmoji('kein solcher eintrag', EMOJI_GRID)).toEqual([]);
  });
});
