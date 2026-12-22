import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { searchPages } from './search.js';
import * as storage from './storage.js';

/** Japanese, Korean and Chinese full-text search (migration 070: folio_cjk_split + phrase queries). */
describe('search: CJK (real PG)', () => {
  let teardownSchema: () => Promise<void>;
  let userId: string;
  let space: string;
  const ids: Record<string, string> = {};

  async function page(key: string, title: string, body: string): Promise<void> {
    const created = await storage.createPage({ space, parentPath: '', title, kind: 'doc' });
    ids[key] = created.id;
    await storage.writeDocBody(created.id, `# ${title}\n\n${body}\n`);
  }

  const find = async (q: string): Promise<string[]> => {
    const hits = await searchPages(q, { userId });
    return Object.entries(ids)
      .filter(([, id]) => hits.some((h) => h.id === id))
      .map(([key]) => key)
      .sort();
  };

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    userId = (await authStore.createUser({ email: 'cjk@search-test.local', name: 'Cjk', passwordHash: 'x', isAdmin: false })).id;
    space = (await storage.createSpace(`Cjk Search ${Date.now()}`, userId)).slug;
    await authStore.setMembership(space, userId, 'admin');

    await page('ja', '日本語のページ', '日本語のページを検索する。ここはカタカナのセットアップガイドです。');
    await page('jaLatin', '社内wikiの使い方', '社内wikiの使い方を説明します。');
    await page('ko', '위키 가이드', '한국어 위키를 검색합니다. 페이지를 편집할 수 있습니다.');
    await page('koTitle', 'Folio 설치 가이드', '설치 방법입니다.');
    await page('zh', '中文文档', '这是一个全文搜索的测试。我们支持中文搜索。');
    await page('latin', 'Roadmap Alpha', 'Plain English text about the wiki and Café Crème.');
  });

  afterAll(async () => {
    await query('DELETE FROM pages_index WHERE space_slug = $1', [space]).catch(() => {});
    await deleteTestSpace(space).catch(() => {});
    await teardownSchema();
  });

  it('finds a Japanese word inside a sentence', async () => {
    expect(await find('検索')).toEqual(['ja']);
    expect(await find('ページ')).toEqual(['ja']);
    expect(await find('日本語')).toEqual(['ja']);
    expect(await find('日本語のページを検索する')).toEqual(['ja']);
  });

  it('keeps neighbouring characters together in a relaxed search', async () => {
    expect(await searchPages('missingword 検索', { userId, relax: true })).toMatchObject([{ id: ids.ja, relaxed: true }]);
    expect(await searchPages('missingword 索検', { userId, relax: true })).toEqual([]);
  });

  it('segments an unspaced mixed query for agent hits and sections but leaves quotes literal', async () => {
    const options = { userId, relax: true, sections: true };
    const q = 'Acmeセットアップの方法';
    expect(await searchPages(q, options)).toMatchObject([{ id: ids.ja, relaxed: true, sections: [{ line: 1 }] }]);
    expect(await searchPages(`"${q}"`, options)).toEqual([]);
    expect(await searchPages('検索する方法', options)).toEqual(expect.arrayContaining([expect.objectContaining({ id: ids.ja })]));
    expect(await searchPages('missingword 検', options)).toMatchObject([{ id: ids.ja }]);
  });

  it('allows a different ending on a syllabic word only in the relaxed search', async () => {
    expect(await searchPages('검색하는', { userId, relax: true })).toMatchObject([{ id: ids.ko, relaxed: true }]);
    expect(await searchPages('"검색하는"', { userId, relax: true })).toEqual([]);
  });

  it('finds a katakana word', async () => {
    expect(await find('セットアップ')).toEqual(['ja']);
    expect(await find('ガイド')).toEqual(['ja']);
  });

  it('finds Latin text inside Japanese, and Japanese next to it', async () => {
    expect(await find('wiki')).toEqual(['jaLatin', 'latin']);
    expect(await find('使い方')).toEqual(['jaLatin']);
    expect(await find('社内wiki')).toEqual(['jaLatin']);
  });

  it('finds a Korean word with a particle or an ending', async () => {
    expect(await find('위키')).toEqual(['ko']);
    expect(await find('검색')).toEqual(['ko']);
    expect(await find('페이지')).toEqual(['ko']);
    expect(await find('한국어 위키')).toEqual(['ko']);
  });

  it('finds Chinese', async () => {
    expect(await find('全文搜索')).toEqual(['zh']);
    expect(await find('中文')).toEqual(['zh']);
  });

  it('matches a substring of a title', async () => {
    expect(await find('설치')).toEqual(['koTitle']);
    expect(await find('使い方')).toContain('jaLatin');
  });

  it('does not match characters that are not next to each other', async () => {
    expect(await find('語ペ')).toEqual([]); // の sits between 語 and ペ
    expect(await find('日語')).toEqual([]);
    expect(await find('키검')).toEqual([]);
    expect(await find('索検')).toEqual([]);
  });

  it('supports a quoted phrase and an exclusion with CJK', async () => {
    expect(await find('"検索する"')).toEqual(['ja']);
    expect(await find('"検する"')).toEqual([]);
    expect(await find('wiki -使い方')).toEqual(['latin']);
  });

  it('keeps Latin and Cyrillic search as it was', async () => {
    expect(await find('roadmap')).toEqual(['latin']);
    expect(await find('creme')).toEqual(['latin']);
    expect(await find('plain english')).toEqual(['latin']);
    expect(await find('Roadmap Alpa')).toEqual(['latin']); // the trigram typo net
  });

  it('shows the original text in the snippet, with no separators', async () => {
    const hit = (await searchPages('検索', { userId })).find((h) => h.id === ids.ja);
    expect(hit?.snippet).toContain('日本語のページを検索する');
    expect(hit?.snippet).not.toMatch(/ /);
    const ko = (await searchPages('위키', { userId })).find((h) => h.id === ids.ko);
    expect(ko?.snippet).toContain('한국어 위키를 검색합니다');
  });

  it('migration 070 recomputes the vector of pages indexed the old way', async () => {
    await query(`UPDATE pages_index SET tsv = to_tsvector('simple', unaccent(plain_text)) WHERE id = $1`, [ids.ja]);
    expect(await find('検索')).toEqual([]);
    const sql = readFileSync(new URL('../db/migrations/070_cjk_search.sql', import.meta.url), 'utf8');
    await query(sql.slice(sql.indexOf('UPDATE pages_index')));
    expect(await find('検索')).toEqual(['ja']);
  });
});
