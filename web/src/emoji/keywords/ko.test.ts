import { describe, expect, it } from 'vitest';
import { EMOJI_CATEGORIES, EMOJI_GRID, filterEmoji } from '../names';
import keywords from './ko';

describe('Korean emoji keywords', () => {
  it('names every emoji and category in Korean', () => {
    expect(Object.keys(keywords.emoji).sort()).toEqual([...EMOJI_GRID].sort());
    for (const emoji of EMOJI_GRID) expect(keywords.emoji[emoji]).toMatch(/[가-힣]/);
    for (const category of EMOJI_CATEGORIES) expect(keywords.categories[category.key]).toMatch(/[가-힣]/);
  });

  it.each([
    ['업무', '📄'], ['표정', '😀'], ['사람', '👋'], ['자연', '🐶'],
    ['음식', '🍕'], ['활동', '⚽'], ['여행', '🚗'], ['기호', '🔴'],
    ['로켓', '🚀'], ['손가락하트', '🫰'], ['완료', '✅'],
  ])('finds the Korean keyword %s', (query, emoji) => {
    expect(filterEmoji(query, EMOJI_GRID)).toContain(emoji);
  });

  it('retains literal emoji and English searches', () => {
    expect(filterEmoji('🚀', EMOJI_GRID)).toContain('🚀');
    expect(filterEmoji('rocket', EMOJI_GRID)).toContain('🚀');
    expect(filterEmoji('없는검색어', EMOJI_GRID)).toEqual([]);
  });
});
