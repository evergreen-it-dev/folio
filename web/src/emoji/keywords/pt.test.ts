import { describe, expect, it } from 'vitest';
import { EMOJI_CATEGORIES, EMOJI_GRID, filterEmoji } from '../names';
import keywords from './pt';

const LATIN = /\p{Script=Latin}/u;

describe('Brazilian Portuguese emoji keywords', () => {
  it('names every emoji and category in Portuguese', () => {
    expect(Object.keys(keywords.emoji).sort()).toEqual([...EMOJI_GRID].sort());
    for (const emoji of EMOJI_GRID) {
      expect(keywords.emoji[emoji].trim()).not.toBe('');
      expect(keywords.emoji[emoji]).toMatch(LATIN);
    }
    for (const category of EMOJI_CATEGORIES) expect(keywords.categories[category.key]).toMatch(LATIN);
  });

  it.each([
    ['foguete', '🚀'], ['coração', '❤️'], ['coracao', '❤️'], ['concluído', '✅'], ['concluido', '✅'],
    ['pasta', '📁'], ['lançamento', '🚀'], ['cachorro', '🐶'], ['joinha', '👍'], ['escritório', '🏢'],
    ['negócios', '📄'], ['carinhas', '😀'], ['bicicleta', '🚲'], ['calendário', '📅'],
  ])('finds the Portuguese keyword %s', (query, emoji) => {
    expect(filterEmoji(query, EMOJI_GRID)).toContain(emoji);
  });

  it('retains literal emoji and English searches', () => {
    expect(filterEmoji('🚀', EMOJI_GRID)).toContain('🚀');
    expect(filterEmoji('rocket', EMOJI_GRID)).toContain('🚀');
    expect(filterEmoji('xyzçãoqwj', EMOJI_GRID)).toEqual([]);
  });
});
