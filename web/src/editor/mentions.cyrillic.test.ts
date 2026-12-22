import { describe, expect, it } from 'vitest';
import { findDisplayMentions, mentionDirectory } from '@shared/mentions';
import { findMentionQuery, mentionText, rankMentions } from './mentions';

describe('Ukrainian display names in page mentions', () => {
  it('completes a name with an apostrophe and a space without a username', () => {
    const users = [{ username: '', name: 'Мар’яна Бойко' }, { username: '', name: 'Олеся Коваль' }];
    const query = findMentionQuery('Привіт @мар’яна бо');
    expect(query).toEqual({ at: 7, query: 'мар’яна бо' });
    const matches = rankMentions(query!.query, users);
    expect(matches.map(mentionText)).toEqual(['@Мар’яна Бойко']);
  });

  it('recognizes full names after a username change and respects word boundaries', () => {
    const names = mentionDirectory([{ username: '', name: 'Оля' }, { username: 'olenka', name: 'Оля Коваль' }]);
    const text = 'До @Оля Коваль, @оля! Привіт@Оля @Оляна';
    const tokens = findDisplayMentions(text, key => names.get(key));
    expect(tokens.map(({ from, to }) => text.slice(from, to))).toEqual(['@Оля Коваль', '@оля']);
  });
});
