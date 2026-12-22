import { describe, expect, it } from 'vitest';
import { DEFAULT_EMOJI_FAVORITES } from '../../../../shared/contracts';
import { closingColonExpansion, findColonQuery, rankEmoji } from '../emoji-complete';
import { EMOJI, emojiByName } from '../emoji-data';
import aliases from './de';

describe('German emoji aliases', () => {
  it('gives every canonical entry a German alias', () => {
    expect(Object.keys(aliases).sort()).toEqual(EMOJI.map(entry => entry.name).sort());
    for (const value of Object.values(aliases)) expect(value).toMatch(/[a-zäöüß]/i);
  });

  it('uses only terms of at least two characters', () => {
    for (const value of Object.values(aliases)) {
      for (const term of value.split(' ')) expect([...term].length).toBeGreaterThanOrEqual(2);
    }
  });

  it('finds and expands German input, with or without umlauts', () => {
    expect(findColonQuery('Notiz :glühbirne')).toMatchObject({ query: 'glühbirne' });
    expect(closingColonExpansion(':glühbirne')).toEqual({ from: 0, emoji: '💡' });
    expect(closingColonExpansion(':gluehbirne')).toEqual({ from: 0, emoji: '💡' });
    expect(closingColonExpansion(':gluhbirne')).toEqual({ from: 0, emoji: '💡' });
  });

  it.each([
    ['hinzufügen', '➕'], ['werkzeuge', '🛠️'], ['achtung', '⚠️'], ['stern', '⭐'],
    ['erledigt', '✅'], ['herz', '❤️'], ['rakete', '🚀'], ['kaffee', '☕'],
  ])('resolves the German alias %s', (alias, emoji) => {
    expect(emojiByName(alias)?.emoji).toBe(emoji);
    expect(closingColonExpansion(`:${alias}`)).toEqual({ from: 0, emoji });
  });

  it('ranks German prefixes and retains English aliases', () => {
    expect(rankEmoji('hinzu', [], 1)[0].emoji).toBe('➕');
    expect(closingColonExpansion(':check')).toEqual({ from: 0, emoji: '✅' });
  });

  it.each([
    ['test', '🧪'], ['tag', '🏷️'], ['une', '1️⃣'], ['wink', '😉'], ['un', '⚠️'], ['bot', '🔜'],
  ])('keeps the first hit for %s with default favorites', (query, emoji) => {
    expect(rankEmoji(query, DEFAULT_EMOJI_FAVORITES, 1)[0].emoji).toBe(emoji);
  });

  it('does not let a German alias shadow another entry', () => {
    for (const [name, value] of Object.entries(aliases)) {
      for (const term of value.split(' ')) expect(emojiByName(term)?.name, `${term} (${name})`).toBe(name);
    }
  });
});
