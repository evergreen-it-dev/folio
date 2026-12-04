import { describe, expect, it } from 'vitest';
import { closingColonExpansion, findColonQuery, rankEmoji } from '../emoji-complete';
import { EMOJI, emojiByName } from '../emoji-data';
import aliases from './ko';

describe('Korean emoji aliases', () => {
  it('gives every canonical entry a Korean alias', () => {
    expect(Object.keys(aliases).sort()).toEqual(EMOJI.map(entry => entry.name).sort());
    for (const value of Object.values(aliases)) expect(value).toMatch(/[가-힣]/);
  });

  it('finds and expands Korean input with the existing minimum query length', () => {
    expect(findColonQuery('Note :더하기')).toMatchObject({ query: '더하기' });
    expect(closingColonExpansion(':더하기')).toEqual({ from: 0, emoji: '➕' });
    expect(findColonQuery(':별')).toBeNull();
  });

  it.each([
    ['더하기', '➕'], ['빼기', '➖'], ['도구', '🛠️'], ['경고', '⚠️'],
    ['즐겨찾기', '⭐'], ['완료', '✅'], ['하트', '❤️'],
  ])('resolves the Korean alias %s', (alias, emoji) => {
    expect(emojiByName(alias)?.emoji).toBe(emoji);
    expect(closingColonExpansion(`:${alias}`)).toEqual({ from: 0, emoji });
  });

  it('ranks Korean prefixes and retains English aliases', () => {
    expect(rankEmoji('더하', [], 1)[0].emoji).toBe('➕');
    expect(emojiByName('별')?.emoji).toBe('⭐');
    expect(closingColonExpansion(':check')).toEqual({ from: 0, emoji: '✅' });
  });
});
