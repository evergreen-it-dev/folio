import { describe, expect, it } from 'vitest';
import { closingColonExpansion, findColonQuery, rankEmoji } from '../emoji-complete';
import { EMOJI, emojiByName } from '../emoji-data';
import aliases from './es';

describe('Spanish emoji aliases', () => {
  it('gives every canonical entry a Spanish alias', () => {
    expect(Object.keys(aliases).sort()).toEqual(EMOJI.map(entry => entry.name).sort());
    for (const value of Object.values(aliases)) expect(value).toMatch(/[a-záéíóúüñ]/);
  });

  it('uses only terms of at least two characters', () => {
    for (const value of Object.values(aliases)) {
      for (const term of value.split(' ')) expect([...term].length).toBeGreaterThanOrEqual(2);
    }
  });

  it('finds and expands Spanish input with the existing minimum query length', () => {
    expect(findColonQuery('Nota :más')).toMatchObject({ query: 'más' });
    expect(closingColonExpansion(':más')).toEqual({ from: 0, emoji: '➕' });
    expect(closingColonExpansion(':mas')).toEqual({ from: 0, emoji: '➕' });
    expect(findColonQuery(':a')).toBeNull();
  });

  it.each([
    ['añadir', '➕'], ['menos', '➖'], ['herramientas', '🛠️'], ['advertencia', '⚠️'],
    ['favorito', '⭐'], ['listo', '✅'], ['corazón', '❤️'], ['cohete', '🚀'],
  ])('resolves the Spanish alias %s', (alias, emoji) => {
    expect(emojiByName(alias)?.emoji).toBe(emoji);
    expect(closingColonExpansion(`:${alias}`)).toEqual({ from: 0, emoji });
  });

  it('ranks Spanish prefixes and retains English aliases', () => {
    expect(rankEmoji('cohe', [], 1)[0].emoji).toBe('🚀');
    expect(emojiByName('estrella')?.emoji).toBe('⭐');
    expect(closingColonExpansion(':check')).toEqual({ from: 0, emoji: '✅' });
  });
});
