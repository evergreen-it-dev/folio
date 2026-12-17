import { describe, expect, it } from 'vitest';
import { EMOJI_CATEGORIES, EMOJI_GRID, filterEmoji } from '../names';
import keywords from './fr';

const FRENCH = /[a-zà-ÿ]/i;

describe('French emoji keywords', () => {
  it('names every emoji and category in French', () => {
    expect(Object.keys(keywords.emoji).sort()).toEqual([...EMOJI_GRID].sort());
    for (const emoji of EMOJI_GRID) expect(keywords.emoji[emoji]).toMatch(FRENCH);
    for (const category of EMOJI_CATEGORIES) expect(keywords.categories[category.key]).toMatch(FRENCH);
  });

  it.each([
    ['affaires', '📄'], ['visages', '😀'], ['gestes', '👋'], ['animaux', '🐶'],
    ['nourriture', '🍕'], ['sport', '⚽'], ['voyage', '🚗'], ['symboles', '🔴'],
    ['fusée', '🚀'], ['fusee', '🚀'], ['déploiement', '🚀'], ['deploiement', '🚀'],
    ['chat', '🐱'], ['café', '☕'], ['cafe', '☕'], ['terminé', '✅'], ['termine', '✅'],
  ])('finds the French keyword %s', (query, emoji) => {
    expect(filterEmoji(query, EMOJI_GRID)).toContain(emoji);
  });

  it('retains literal emoji and English searches', () => {
    expect(filterEmoji('🚀', EMOJI_GRID)).toContain('🚀');
    expect(filterEmoji('rocket', EMOJI_GRID)).toContain('🚀');
    expect(filterEmoji('recherche introuvable', EMOJI_GRID)).toEqual([]);
  });
});
