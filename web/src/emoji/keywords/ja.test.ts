import { describe, expect, it } from 'vitest';
import { EMOJI_CATEGORIES, EMOJI_GRID, filterEmoji } from '../names';
import keywords from './ja';

const JAPANESE = /[぀-ヿ一-鿿]/;

describe('Japanese emoji keywords', () => {
  it('names every emoji and category in Japanese', () => {
    expect(Object.keys(keywords.emoji).sort()).toEqual([...EMOJI_GRID].sort());
    for (const emoji of EMOJI_GRID) expect(keywords.emoji[emoji]).toMatch(JAPANESE);
    for (const category of EMOJI_CATEGORIES) expect(keywords.categories[category.key]).toMatch(JAPANESE);
  });

  it.each([
    ['業務', '📄'], ['表情', '😀'], ['ジェスチャー', '👋'], ['動物', '🐶'],
    ['食べ物', '🍕'], ['スポーツ', '⚽'], ['旅行', '🚗'], ['記号', '🔴'],
    ['ロケット', '🚀'], ['指ハート', '🫰'], ['完了', '✅'],
  ])('finds the Japanese keyword %s', (query, emoji) => {
    expect(filterEmoji(query, EMOJI_GRID)).toContain(emoji);
  });

  it('retains literal emoji and English searches', () => {
    expect(filterEmoji('🚀', EMOJI_GRID)).toContain('🚀');
    expect(filterEmoji('rocket', EMOJI_GRID)).toContain('🚀');
    expect(filterEmoji('存在しない検索語', EMOJI_GRID)).toEqual([]);
  });
});
