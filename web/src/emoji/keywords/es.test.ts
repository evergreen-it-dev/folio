import { describe, expect, it } from 'vitest';
import { EMOJI_CATEGORIES, EMOJI_GRID, filterEmoji } from '../names';
import keywords from './es';

const SPANISH = /[a-záéíóúüñ]/;

describe('Spanish emoji keywords', () => {
  it('names every emoji and category in Spanish', () => {
    expect(Object.keys(keywords.emoji).sort()).toEqual([...EMOJI_GRID].sort());
    for (const emoji of EMOJI_GRID) expect(keywords.emoji[emoji]).toMatch(SPANISH);
    for (const category of EMOJI_CATEGORIES) expect(keywords.categories[category.key]).toMatch(SPANISH);
  });

  it.each([
    ['negocios', '📄'], ['caritas', '😀'], ['gestos', '👋'], ['animales', '🐶'],
    ['comida', '🍕'], ['deportes', '⚽'], ['viajes', '🚗'], ['símbolos', '🔴'],
    ['cohete', '🚀'], ['listo', '✅'], ['corazón', '❤️'],
  ])('finds the Spanish keyword %s', (query, emoji) => {
    expect(filterEmoji(query, EMOJI_GRID)).toContain(emoji);
  });

  it('finds terms typed without accents', () => {
    expect(filterEmoji('corazon', EMOJI_GRID)).toContain('❤️');
    expect(filterEmoji('simbolos', EMOJI_GRID)).toContain('🔴');
  });

  it('retains literal emoji and English searches', () => {
    expect(filterEmoji('🚀', EMOJI_GRID)).toContain('🚀');
    expect(filterEmoji('rocket', EMOJI_GRID)).toContain('🚀');
    expect(filterEmoji('término inexistente', EMOJI_GRID)).toEqual([]);
  });
});
