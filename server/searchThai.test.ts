import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import { query, withTransaction } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import * as pageAccess from './pageAccess.js';
import { hasCjk, rankedTerms, searchPages, searchPublicSpace } from './search.js';
import { parserSafe } from './searchText.js';
import * as storage from './storage.js';

/** Thai full-text search (migration 091: folio_cjk_split splits Thai by letter; search.ts verifies the text). */
describe('search: Thai (real PG)', () => {
  let teardownSchema: () => Promise<void>;
  let userId: string;
  let strangerId: string;
  let owner: Awaited<ReturnType<typeof authStore.createUser>>;
  let space: string;
  const ids: Record<string, string> = {};

  // "Today we made iced green tea with honey and kept it in the fridge for two hours" (the text of issue #129).
  const TEA = 'วันนี้เราชงชาเขียวเย็นใส่น้ำผึ้งแล้วแช่ตู้เย็นไว้สองชั่วโมง';
  // One long page: every frequent letter passes the 256 positions the index keeps of a lexeme long before the end.
  const LONG = `${'เรานั่งอ่านหนังสือในสวนหลังบ้านตอนเย็น '.repeat(400)}\n\nมังคุดสุกอยู่ท้ายสวน`;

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
    owner = await authStore.createUser({ email: 'thai@search-test.local', name: 'Thai', passwordHash: 'x', isAdmin: false });
    userId = owner.id;
    strangerId = (await authStore.createUser({ email: 'thai-other@search-test.local', name: 'Other', passwordHash: 'x', isAdmin: false })).id;
    space = (await storage.createSpace(`Thai Search ${Date.now()}`, userId)).slug;
    await authStore.setMembership(space, userId, 'admin');
    await authStore.setMembership(space, strangerId, 'editor');

    await page('tea', 'บันทึกประจำวัน', TEA);
    await page('rice', 'ครัว', 'ข้าวหอมหุงใหม่');
    await page('news', 'ประกาศ', 'ข่าวด่วนเช้านี้');
    await page('white', 'สี', 'ผนังสีขาวสะอาด');
    await page('title', 'คู่มือการติดตั้ง', 'ทำตามขั้นตอน');
    await page('mixed', 'รุ่นใหม่', 'ใช้ Folioรุ่น2 ออกเมื่อปี ๒๕๖๗ ราคา฿500');
    // SARA AM typed as NIKHAHIT + SARA AA, a tone mark before the vowel below, a zero-width space inside a word,
    // and MAIYAMOK after a space.
    await page('typed', 'Typed', 'นํ้าตาล และ ป\u0E48\u0E39 กับ กระ\u200Bเป๋า เด็ก ๆ');
    await page('long', 'Long', LONG);
    await page('cjk', '日本語のページ', '日本語のページを検索する。');
    await page('latin', 'Roadmap Alpha', 'Plain English text about Café Crème.');
  });

  afterAll(async () => {
    await query('DELETE FROM pages_index WHERE space_slug = $1', [space]).catch(() => {});
    await deleteTestSpace(space).catch(() => {});
    await teardownSchema();
  });

  it('finds a word at the start, in the middle and at the end of an unspaced run', async () => {
    expect(await find('วันนี้')).toEqual(['tea']);
    expect(await find('น้ำผึ้ง')).toEqual(['tea']);
    expect(await find('ตู้เย็น')).toEqual(['tea']);
    expect(await find('ชั่วโมง')).toEqual(['tea']);
    expect(await find(TEA)).toEqual(['tea']);
    expect(await find('น้ำผึ้ง ตู้เย็น')).toEqual(['tea']);
  });

  it('keeps tone marks apart', async () => {
    expect(await find('ข้าว')).toEqual(['rice']);
    expect(await find('ข่าว')).toEqual(['news']);
    expect(await find('ขาว')).toEqual(['white']);
    expect(await find('ข๊าว')).toEqual([]);
    expect(await find('นำผึ้ง')).toEqual([]);
    expect(await find('น้ำผึง')).toEqual([]);
  });

  it('does not match letters that are not next to each other', async () => {
    expect(await find('ชาเย็น')).toEqual([]); // "green" sits between them
    expect(await find('ผึ้งน้ำ')).toEqual([]);
  });

  it('supports a quoted phrase and an excluded word', async () => {
    expect(await find('"ชาเขียวเย็น"')).toEqual(['tea']);
    expect(await find('"เขียวชา"')).toEqual([]);
    expect(await find('สวน')).toEqual(['long']);
    expect(await find('เย็น')).toEqual(['long', 'tea']);
    expect(await find('เย็น -น้ำผึ้ง')).toEqual(['long']);
    expect(await find('เย็น -มังคุด')).toEqual(['tea']); // the excluded word is far down the long page
    expect(await find('เย็น -"ชาเขียว"')).toEqual(['long']);
  });

  it('finds a part of a title, with its marks', async () => {
    expect(await find('ติดตั้ง')).toEqual(['title']);
    expect(await find('คู่มือ')).toEqual(['title']);
    expect(await find('คูมือ')).toEqual([]);
    expect(await find('ติดตัง')).toEqual([]);
  });

  it('reads Thai next to Latin letters and digits; Thai digits make one word, as Latin digits do', async () => {
    expect(await find('Folio')).toEqual(['mixed']);
    expect(await find('folioรุ่น')).toEqual(['mixed']);
    expect(await find('รุ่น2')).toEqual(['mixed']);
    expect(await find('๒๕๖๗')).toEqual(['mixed']);
    expect(await find('๒๕')).toEqual([]);
    expect(await find('ปี ๒๕๖๗')).toEqual(['mixed']);
    expect(await find('ราคา 500')).toEqual(['mixed']);
    expect(await find('฿500')).toEqual(['mixed']);
  });

  it('matches two spellings that look the same, and text with a zero-width space or a spaced MAIYAMOK', async () => {
    for (const q of ['น้ำตาล', 'นํ้าตาล', 'ป\u0E39\u0E48', 'ป\u0E48\u0E39', 'กระเป๋า', 'เด็กๆ', 'เด็ก']) expect(await find(q), q).toEqual(['typed']);
  });

  it('finds a word far down a long page, and shows it', async () => {
    expect(await find('มังคุด')).toEqual(['long']);
    expect(await find('"มังคุดสุก"')).toEqual(['long']);
    const [hit] = await searchPages('มังคุด', { userId });
    expect(hit.snippet).toContain('มังคุด');
  });

  it('takes a stray mark, and a term of punctuation only, without an error', async () => {
    for (const q of ['\u0E48า', '"\u0E49"', 'ๆ', 'น้ำผึ้ง -ๆ', '"ก(*)[+?"', 'ก\\', `"${'น้ำ'.repeat(330)}"`]) await expect(searchPages(q, { userId })).resolves.toBeInstanceOf(Array);
  });

  it('shows the original text in the snippet, with no separators', async () => {
    const hit = (await searchPages('น้ำผึ้ง', { userId })).find((h) => h.id === ids.tea);
    expect(hit?.snippet).toContain('ใส่น้ำผึ้งแล้วแช่ตู้เย็น');
    expect(hit?.snippet).not.toContain('\u2009');
  });

  it('serves the relaxed agent search and its section hints', async () => {
    const options = { userId, relax: true, sections: true };
    // Like a CJK compound, a Thai one is also read as its words, so other pages may follow the strict hit.
    const [strict] = await searchPages('น้ำผึ้ง', options);
    expect(strict).toMatchObject({ id: ids.tea, sections: [{ line: 1 }] });
    expect(strict.relaxed).toBeUndefined();
    const hits = await searchPages('น้ำผึ้ง missingword', options);
    expect(hits[0]).toMatchObject({ id: ids.tea, relaxed: true, sections: [{ line: 1 }] });
    expect(hits[0].snippet).toContain('น้ำผึ้ง');
    expect(hits[0].snippet).not.toContain('\u2009');
    expect(await searchPages('"น้ำผึ้ง missingword"', options)).toEqual([]);
    // Unspaced words of a question are told apart and searched one by one.
    expect(await searchPages('ตู้เย็นมังกร', options)).toEqual(expect.arrayContaining([expect.objectContaining({ id: ids.tea, relaxed: true })]));
  });

  it('never returns a restricted page to a user without access', async () => {
    await page('secret', 'ความลับ', 'ทุเรียนหมอนทอง');
    await pageAccess.setAccess(owner, await storage.requireEntry(ids.secret), 'restricted', []);
    expect(await find('ทุเรียน')).toEqual(['secret']);
    for (const q of ['ทุเรียน', 'ความลับ', '"หมอนทอง"', 'ทุเรียน missingword']) {
      expect(await searchPages(q, { userId: strangerId, relax: true, sections: true }), q).toEqual([]);
    }
  });

  it('keeps a restricted page out of the public site, out of another space and out of an exclusion', async () => {
    await page('open', 'สวนผลไม้', 'ลำไยหวานจากเชียงใหม่');
    await page('closed', 'ห้องลับ', 'ลำไยหวาน และ สละ');
    await pageAccess.setAccess(owner, await storage.requireEntry(ids.closed), 'restricted', []);
    const hits = async (q: string, options: Parameters<typeof searchPages>[1]) => (await searchPages(q, options)).map((h) => h.id);
    expect(await hits('ลำไย', { userId: strangerId })).toEqual([ids.open]);
    // A word that only the restricted page has neither shows it nor changes what an exclusion returns.
    expect(await hits('ลำไย -สละ', { userId: strangerId })).toEqual([ids.open]);
    expect(await hits('ลำไย -สละ', { userId })).toEqual([ids.open]);
    expect(await hits('สละ -ลำไย', { userId: strangerId, relax: true })).toEqual([]);

    await authStore.setSpaceVisibility(space, 'public');
    try {
      expect((await searchPublicSpace('ลำไย', space)).map((h) => h.id)).toEqual([ids.open]);
      for (const q of ['สละ', 'ห้องลับ', 'สละ missingword']) expect(await searchPublicSpace(q, space, { relax: true }), q).toEqual([]);
    } finally {
      await authStore.setSpaceVisibility(space, 'private');
    }

    const elsewhere = (await storage.createSpace(`Thai Elsewhere ${Date.now()}`, strangerId)).slug;
    await authStore.setMembership(elsewhere, strangerId, 'admin');
    try {
      expect(await hits('ลำไย', { userId: strangerId, space: elsewhere })).toEqual([]);
      const outsider = (await authStore.createUser({ email: 'thai-out@search-test.local', name: 'Out', passwordHash: 'x', isAdmin: false })).id;
      expect(await hits('ลำไย', { userId: outsider })).toEqual([]);
      expect(await hits('ลำไย', { userId: outsider, space, relax: true })).toEqual([]);
    } finally {
      await deleteTestSpace(elsewhere);
    }
  });

  it('indexes and saves a page whose search vector would be too long, and migrates one', async () => {
    const marks = ['\u0E31', '\u0E34', '\u0E35', '\u0E36', '\u0E37', '\u0E38', '\u0E39', '\u0E47', '\u0E48', '\u0E49', '\u0E4A', '\u0E4B', '\u0E4C', '\u0E4E'];
    // Distinct addresses, then distinct Thai letters with marks: each takes more room in a vector than in the text.
    const letter = (n: number) => String.fromCharCode(97 + (n % 26));
    const lines = Array.from({ length: 20_000 }, (_, i) => `${letter(i)}${letter(i / 26)}.${letter(i / 676)}b/${letter(i / 26)}${letter(i)}${letter(i / 676)}\n`).join('');
    // Every consonant with one, then two, then three marks: the shorter the unit, the more of them fit.
    let tails = [''];
    const units: string[] = [];
    for (let n = 0; n < 3; n++) {
      tails = tails.flatMap((tail) => marks.map((mark) => tail + mark));
      for (const tail of tails) for (let c = 0; c < 46; c++) units.push(String.fromCharCode(0x0e01 + c) + tail);
    }
    const thai = units.join('');
    const heavy = `ต้นฉบับ\n\n${lines}${thai}`;
    // Migration 070 took such a page: it read 200 000 characters, with Thai runs as single words.
    await expect(query(`SELECT to_tsvector('simple', ${parserSafe('folio_cjk_split($1)')})`, [storage.capForTsvector(heavy)])).rejects.toMatchObject({ code: '54000' });

    await page('heavy', 'Heavy', heavy);
    expect(await find('ต้นฉบับ')).toEqual(['heavy']);
    // Inside a transaction the refused statement must not take the rest with it.
    await withTransaction(async (client) => {
      await storage.withIndexableText(heavy, (text) => client.query(`SELECT to_tsvector('simple', ${parserSafe('folio_cjk_split($1)')})`, [text]), client);
      await client.query('SELECT 1');
    });

    await query(`UPDATE pages_index SET tsv = to_tsvector('simple', 'old') WHERE id = ANY($1)`, [[ids.heavy, ids.tea]]);
    const sql = readFileSync(new URL('../db/migrations/091_thai_search.sql', import.meta.url), 'utf8');
    await query(sql.slice(sql.indexOf('DO $do$')));
    expect(await find('ต้นฉบับ')).toEqual(['heavy']);
    expect(await find('น้ำผึ้ง')).toContain('tea');
  }, 60_000);

  it('makes of any text what the plain regular expressions make of it, and of text without Thai what 070 makes', async () => {
    const definition = (file: string, name: string): string => {
      const sql = readFileSync(new URL(`../db/migrations/${file}`, import.meta.url), 'utf8');
      const from = sql.indexOf('CREATE OR REPLACE FUNCTION');
      return sql.slice(from, sql.indexOf('$f$;', from) + 4).replace('folio_cjk_split', name);
    };
    await query(definition('070_cjk_search.sql', 'split_070'));
    await query(`CREATE FUNCTION split_plain(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $f$
      SELECT regexp_replace(regexp_replace(regexp_replace(split_070(t),
        E'([\\u0E48-\\u0E4B])([\\u0E38-\\u0E3A])', E'\\\\2\\\\1', 'g'),
        E'([\\u0E48-\\u0E4B]?)\\u0E4D([\\u0E48-\\u0E4B]?)\\u0E32', E'\\\\1\\\\2\\u0E33', 'g'),
        E'([\\u0E01-\\u0E2E\\u0E30\\u0E32\\u0E33\\u0E40-\\u0E45][\\u0E31\\u0E34-\\u0E3A\\u0E47-\\u0E4E]*)', E'\\u2009\\\\1\\u2009', 'g') $f$`);
    let seed = 7;
    const pick = (set: string[]): string => set[(seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % set.length >>> 0];
    const sample = (set: string[]) => Array.from({ length: 4000 }, (_, i) => Array.from({ length: i % 40 }, () => pick(set)).join(''));
    const other = ['a', '1', ' ', '.', '\u2009', '\u200B', '\u691C', '\u30FC', '\uD55C'];
    const thai = [...'\u0E01\u0E19\u0E32\u0E33\u0E4D\u0E31\u0E34\u0E38\u0E39\u0E3A\u0E48\u0E49\u0E4A\u0E4B\u0E4C\u0E40\u0E46'];
    const differ = async (reference: string, texts: string[]) =>
      (await query<{ t: string }>(`SELECT t FROM unnest($1::text[]) t WHERE folio_cjk_split(t) IS DISTINCT FROM ${reference}(t) LIMIT 3`, [texts])).map((r) => r.t);
    expect(await differ('split_plain', sample([...thai, ...thai, ...other]))).toEqual([]);
    expect(await differ('split_070', sample(other))).toEqual([]);
    const started = performance.now();
    await query('SELECT length(folio_cjk_split($1))', ['\u0E01\u0E4D\u0E32'.repeat(66_000)]);
    // About 40 ms; over 500 with a captured optional tone mark.
    expect(performance.now() - started).toBeLessThan(400);
  });

  it('answers a long repeated text quickly, strict and relaxed', async () => {
    await page('repeated', 'Repeated', `${'ก'.repeat(120_000)}\n\n${'検'.repeat(120_000)}`);
    for (const ch of ['ก', '検']) {
      const started = performance.now();
      const hits = await searchPages(`"${ch.repeat(90)}"`, { userId, sections: true });
      await searchPages(`${ch.repeat(90)} missingword`, { userId, relax: true, sections: true });
      // Seconds for each of them when ts_headline reads the whole page for the whole phrase.
      expect(performance.now() - started).toBeLessThan(5_000);
      if (ch === 'ก') expect(hits.map((h) => h.id)).toContain(ids.repeated);
    }
  }, 60_000);

  it('returns the hits, with plain excerpts, when the snippet cannot be made', async () => {
    await page('broken', 'Broken', `KABOOM มะพร้าวน้ำหอม`);
    await query('ALTER FUNCTION folio_cjk_split(text) RENAME TO split_real');
    await query(`CREATE FUNCTION folio_cjk_split(t text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $f$
      BEGIN
        IF strpos(t, 'KABOOM') > 0 THEN RAISE EXCEPTION 'broken' USING ERRCODE = 'internal_error'; END IF;
        RETURN split_real(t);
      END $f$`);
    try {
      for (const options of [{ userId, sections: true }, { userId, relax: true, sections: true }]) {
        const hits = await searchPages('มะพร้าว', options);
        expect(hits[0]).toMatchObject({ id: ids.broken });
        expect(hits[0].snippet).toContain('มะพร้าวน้ำหอม');
        expect(hits[0].sections).toBeUndefined();
      }
      const relaxed = await searchPages('มะพร้าว missingword', { userId, relax: true });
      expect(relaxed[0]).toMatchObject({ id: ids.broken, relaxed: true });
      expect(relaxed[0].snippet).toContain('มะพร้าว');
    } finally {
      await query('DROP FUNCTION folio_cjk_split(text)');
      await query('ALTER FUNCTION split_real(text) RENAME TO folio_cjk_split');
    }
  });

  it('ranks a query of a few words by all of it, and a long one by its start', () => {
    const few = ['\u0E42\u0E23\u0E07\u0E40\u0E23\u0E35\u0E22\u0E19', '\u0E2B\u0E19\u0E31\u0E07\u0E2A\u0E37\u0E2D', '\u691C\u7D22'];
    expect(rankedTerms(few)).toEqual(few);
    const many = Array.from({ length: 24 }, () => '\u691C\u7D22\u65B9');
    expect(rankedTerms(many).join('')).toHaveLength(12);
  });

  it('leaves CJK and Latin search as they were', async () => {
    expect(await find('検索')).toEqual(['cjk']);
    expect(await find('索検')).toEqual([]);
    expect(await find('creme')).toEqual(['latin']);
    expect(await find('plain english')).toEqual(['latin']);
    expect(await find('Roadmap Alpa')).toEqual(['latin']);
  });

  it('splits in SQL exactly the letters the server treats as Thai', async () => {
    const block = Array.from({ length: 0x80 }, (_, i) => String.fromCharCode(0x0e00 + i));
    const split = await query<{ c: string; cut: boolean }>(
      `SELECT c, folio_cjk_split(c) <> c AS cut FROM unnest($1::text[]) WITH ORDINALITY AS t(c, n) ORDER BY n`,
      [block],
    );
    expect(split.filter((r) => r.cut).map((r) => r.c)).toEqual(block.filter(hasCjk));
  });

  it('migration 091 recomputes pages indexed the old way and leaves the others alone', async () => {
    const version = async (id: string): Promise<string> => (await query<{ v: string }>('SELECT xmin::text AS v FROM pages_index WHERE id = $1', [id]))[0].v;
    const written = (await query<{ tsv: string }>('SELECT tsv::text AS tsv FROM pages_index WHERE id = $1', [ids.tea]))[0].tsv;
    await query(`UPDATE pages_index SET tsv = to_tsvector('simple', unaccent(plain_text)) WHERE id = $1`, [ids.tea]);
    expect(await find('น้ำผึ้ง')).toEqual([]);
    const others = [await version(ids.cjk), await version(ids.latin)];
    const sql = readFileSync(new URL('../db/migrations/091_thai_search.sql', import.meta.url), 'utf8');
    await query(sql.slice(sql.indexOf('DO $do$')));
    expect(await find('น้ำผึ้ง')).toEqual(['tea']);
    expect((await query<{ tsv: string }>('SELECT tsv::text AS tsv FROM pages_index WHERE id = $1', [ids.tea]))[0].tsv).toBe(written);
    expect([await version(ids.cjk), await version(ids.latin)]).toEqual(others);
  });
});
