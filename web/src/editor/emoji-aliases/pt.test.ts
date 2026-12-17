import { describe, expect, it } from 'vitest';
import { closingColonExpansion, findColonQuery, rankEmoji } from '../emoji-complete';
import { EMOJI, emojiByName } from '../emoji-data';
import aliases from './pt';

describe('Brazilian Portuguese emoji aliases', () => {
  it('gives every canonical entry a Portuguese alias', () => {
    expect(Object.keys(aliases).sort()).toEqual(EMOJI.map(entry => entry.name).sort());
    for (const value of Object.values(aliases)) expect(value).toMatch(/\p{L}{2}/u);
  });

  it('uses only terms of at least two characters, without repeats inside an entry', () => {
    for (const value of Object.values(aliases)) {
      const terms = value.split(' ');
      for (const term of terms) expect([...term].length).toBeGreaterThanOrEqual(2);
      expect(new Set(terms).size).toBe(terms.length);
    }
  });

  it('keeps every term typeable after a colon', () => {
    for (const value of Object.values(aliases)) {
      for (const term of value.split(' ')) expect(findColonQuery(`:${term}`)).toMatchObject({ query: term });
    }
  });

  it('never shares a term between two entries or with an English name', () => {
    const seen = new Map<string, string>();
    const names = new Set(EMOJI.map(entry => entry.name));
    for (const [name, value] of Object.entries(aliases)) {
      for (const term of value.split(' ')) {
        expect(seen.get(term), term).toBeUndefined();
        seen.set(term, name);
        if (names.has(term)) expect(term, `${term} shadows an English name`).toBe(name);
      }
    }
  });

  it('finds and expands Portuguese input with the existing minimum query length', () => {
    expect(findColonQuery('Nota :foguete')).toMatchObject({ query: 'foguete' });
    expect(findColonQuery('Nota :coração')).toMatchObject({ query: 'coração' });
    expect(closingColonExpansion(':foguete')).toEqual({ from: 0, emoji: '🚀' });
    expect(findColonQuery(':um')).toMatchObject({ query: 'um' });
    expect(findColonQuery(':x')).toBeNull();
  });

  it.each([
    ['mais', '➕'], ['menos', '➖'], ['ferramentas', '🛠️'], ['atenção', '⚠️'], ['atencao', '⚠️'],
    ['estrela', '⭐'], ['pronto', '✅'], ['coração', '❤️'], ['coracao', '❤️'], ['foguete', '🚀'],
    ['lançamento', '🚀'], ['lancamento', '🚀'], ['joinha', '👍'], ['café', '☕'], ['cafe', '☕'],
  ])('resolves the Portuguese alias %s', (alias, emoji) => {
    expect(emojiByName(alias)?.emoji).toBe(emoji);
    expect(closingColonExpansion(`:${alias}`)).toEqual({ from: 0, emoji });
  });

  it('ranks Portuguese prefixes and retains English aliases', () => {
    expect(rankEmoji('fogu', [], 1)[0].emoji).toBe('🚀');
    expect(emojiByName('estrela')?.emoji).toBe('⭐');
    expect(closingColonExpansion(':check')).toEqual({ from: 0, emoji: '✅' });
  });
});
