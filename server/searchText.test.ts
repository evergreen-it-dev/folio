/**
 * What PostgreSQL's text search parser is given (searchText.ts): texts that held it for many seconds are read at once,
 * and ordinary text is indexed exactly as before.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import { query, queryOne } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { searchPages } from './search.js';
import { parserSafe } from './searchText.js';
import * as storage from './storage.js';
import * as tables from './tables/service.js';

/** One table cell holds 50,000 characters. */
const fill = (unit: string, length = 49_000): string => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

const ORDINARY = [
  'The quick brown fox jumps over the lazy dog, again and again; it\'s 3.14 times faster (v2.0.1).',
  '\u0428\u0432\u0438\u0434\u043a\u0430 \u0431\u0443\u0440\u0430 \u043b\u0438\u0441\u0438\u0446\u044f \u043f\u0435\u0440\u0435\u0441\u0442\u0440\u0438\u0431\u0443\u0454 \u0447\u0435\u0440\u0435\u0437 \u043b\u0435\u0434\u0430\u0447\u043e\u0433\u043e \u043f\u0441\u0430 — «\u0449\u0435 \u0440\u0430\u0437», \u043e\u0431\'\u0454\u043a\u0442 №5, \u0491\u0430\u043d\u043e\u043a \u0456 \u0457\u0436\u0430\u043a.',
  '日本語のページを検索する。한국어 위키를 검색합니다. 这是一个全文搜索的测试。',
  'const user_name_of_record = await db.users.find_by_id(req.params.userId); // TODO: snake_case_stays_whole',
  'if (a<b && c>d) { return x?.y ?? `z-${w}`; } #!/usr/bin/env node -e "process.exit(1)"',
  'https://user@example.com:8443/a/very/long-path_with.parts/and?query=1&other=two%20words#section-3 www.example.org',
  `https://example.com/search?${Array.from({ length: 8 }, (_, i) => `param_${i}=value-${i}`).join('&')}`,
  'mail first.last+tag@sub.example.co.uk, second_one@example.com;third@example.com',
  '<div class="note"><b>bold</b> <!-- a comment --> <a href="x.html" title=\'t\'>link</a></div> &amp; &#169;',
  '| Name | Status |\n| ---- | ------ |\n| Café Crème | :status[Done]{color=green} |\n----------------------------------------------------------------',
  'see --> here <!-- kept --> and /etc/nginx/conf.d/default.conf ~/notes.md C:\\Users\\me\\file.txt',
  'sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_-x',
];

const PATHOLOGICAL: Array<[string, string]> = [
  ['_a', fill('_a')],
  ['a@1', fill('a@1')],
  ['<!--', fill('<!--')],
  ['<!--_a', fill('<!--_a')],
  ['<!-- a ', fill('<!-- a ')],
  ['<!-- after a closed one', `<!-- x --> ${fill('<!-- a ')}`],
  ['#=&', fill('#=&')],
  ['/~', fill('/~')],
  ['fullwidth', fill('＠ａ１')],
];

describe('the guard in front of the text search parser (real PG)', () => {
  let teardownSchema: () => Promise<void>;
  let userId: string;
  let space: string;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    userId = (await authStore.createUser({ email: 'guard@search-test.local', name: 'Guard', passwordHash: 'x', isAdmin: false })).id;
    space = (await storage.createSpace(`Guard Search ${Date.now()}`, userId)).slug;
    await authStore.setMembership(space, userId, 'admin');
  });

  afterAll(async () => {
    await query('DELETE FROM pages_index WHERE space_slug = $1', [space]).catch(() => {});
    await deleteTestSpace(space).catch(() => {});
    await teardownSchema();
  });

  it.each(ORDINARY.map((text) => [text.slice(0, 40), text]))('indexes and marks ordinary text as before: %s', async (_name, text) => {
    const row = await queryOne<Record<string, unknown>>(
      `SELECT to_tsvector('simple', unaccent(folio_cjk_split($1)))::text AS plain,
              to_tsvector('simple', ${parserSafe('unaccent(folio_cjk_split($1))')})::text AS guarded,
              ${parserSafe('folio_cjk_split($1)')} AS shown, folio_cjk_split($1) AS before`,
      [text],
    );
    expect(row!.guarded).toBe(row!.plain);
    // The separators are the ones a snippet drops.
    const bare = (s: unknown) => String(s).replace(/\u2009/g, '');
    expect(bare(row!.shown)).toBe(bare(row!.before));
  });

  it.each(PATHOLOGICAL)('reads a text made of %j at once', async (_name, text) => {
    const start = performance.now();
    await query(`SELECT length(to_tsvector('simple', ${parserSafe('unaccent(folio_cjk_split($1))')}))`, [text]);
    // Under 200 ms on an idle machine; the margin is for a busy one. Without the guard: 4 to 80 seconds.
    expect(performance.now() - start).toBeLessThan(1_000);
  }, 120_000);

  it('stores and finds a table row a guest could send, without holding the database', async () => {
    const page = await storage.createPage({ space, parentPath: '', title: 'Answers', kind: 'table', columns: [{ id: 'note', name: 'Note', type: 'text' }] });
    const start = performance.now();
    await tables.insertRows(page.id, [{ note: `pineapple ${fill('a@1', 24_000)}` }, { note: fill('<!--', 24_000) }]);
    const hits = await searchPages('pineapple', { userId, sections: true });
    await searchPages(`pineapple "${fill('_a', 900)}"`, { userId, relax: true });
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(hits.map((h) => h.id)).toContain(page.id);
    expect(hits[0].snippet).not.toContain('\u2009');
  }, 120_000);
});
