import { describe, expect, it } from 'vitest';
import { closingColonExpansion, findColonQuery, rankEmoji } from '../emoji-complete';
import { EMOJI, emojiByName } from '../emoji-data';
import aliases from './fr';

describe('French emoji aliases', () => {
  it('gives every canonical entry a French alias', () => {
    expect(Object.keys(aliases).sort()).toEqual(EMOJI.map(entry => entry.name).sort());
    for (const value of Object.values(aliases)) expect(value).toMatch(/[a-zà-ÿ]/i);
  });

  it('uses only terms of at least two characters', () => {
    for (const value of Object.values(aliases)) {
      for (const term of value.split(' ')) expect([...term].length).toBeGreaterThanOrEqual(2);
    }
  });

  it('finds and expands French input, accented or not', () => {
    expect(findColonQuery('Note :fusée')).toMatchObject({ query: 'fusée' });
    expect(closingColonExpansion(':fusée')).toEqual({ from: 0, emoji: '🚀' });
    expect(closingColonExpansion(':fusee')).toEqual({ from: 0, emoji: '🚀' });
  });

  it.each([
    ['ajouter', '➕'], ['supprimer', '➖'], ['outils', '🛠️'], ['attention', '⚠️'],
    ['étoile', '⭐'], ['etoile', '⭐'], ['terminé', '✅'], ['termine', '✅'],
    ['coeur', '❤️'], ['lancement', '🚀'], ['café', '☕'], ['cafe', '☕'],
  ])('resolves the French alias %s', (alias, emoji) => {
    expect(emojiByName(alias)?.emoji).toBe(emoji);
    expect(closingColonExpansion(`:${alias}`)).toEqual({ from: 0, emoji });
  });

  it('ranks French prefixes and retains English aliases', () => {
    expect(rankEmoji('ajou', [], 1)[0].emoji).toBe('➕');
    expect(emojiByName('favori')?.emoji).toBe('⭐');
    expect(closingColonExpansion(':check')).toEqual({ from: 0, emoji: '✅' });
  });

  it('does not let a French alias shadow another entry', () => {
    for (const [name, value] of Object.entries(aliases)) {
      for (const term of value.split(' ')) expect(emojiByName(term)?.name, `${term} (${name})`).toBe(name);
    }
  });
});
