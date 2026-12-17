import { describe, expect, it } from 'vitest';
import { closingColonExpansion, findColonQuery, rankEmoji } from '../emoji-complete';
import { EMOJI, emojiByName } from '../emoji-data';
import aliases from './ja';

describe('Japanese emoji aliases', () => {
  it('gives every canonical entry a Japanese alias', () => {
    expect(Object.keys(aliases).sort()).toEqual(EMOJI.map(entry => entry.name).sort());
    for (const value of Object.values(aliases)) expect(value).toMatch(/[぀-ヿ一-鿿]/);
  });

  it('uses only terms of at least two characters', () => {
    for (const value of Object.values(aliases)) {
      for (const term of value.split(' ')) expect([...term].length).toBeGreaterThanOrEqual(2);
    }
  });

  it('finds and expands Japanese input with the existing minimum query length', () => {
    expect(findColonQuery('Note :プラス')).toMatchObject({ query: 'プラス' });
    expect(closingColonExpansion(':プラス')).toEqual({ from: 0, emoji: '➕' });
    expect(findColonQuery(':星')).toBeNull();
  });

  it.each([
    ['追加', '➕'], ['プラス', '➕'], ['マイナス', '➖'], ['道具', '🛠️'], ['警告', '⚠️'],
    ['お気に入り', '⭐'], ['完了', '✅'], ['ハート', '❤️'], ['ロケット', '🚀'],
  ])('resolves the Japanese alias %s', (alias, emoji) => {
    expect(emojiByName(alias)?.emoji).toBe(emoji);
    expect(closingColonExpansion(`:${alias}`)).toEqual({ from: 0, emoji });
  });

  it('ranks Japanese prefixes and retains English aliases', () => {
    expect(rankEmoji('プラ', [], 1)[0].emoji).toBe('➕');
    expect(emojiByName('ほし')?.emoji).toBe('⭐');
    expect(closingColonExpansion(':check')).toEqual({ from: 0, emoji: '✅' });
  });
});
