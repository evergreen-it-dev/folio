import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../db/migrate.js';
import { getPool } from '../db/pool.js';
import { setUpTestSchema } from '../db/testSchema.js';
import { createUser } from './store.js';

describe('Korean, Japanese, Spanish, Portuguese, French and German language preferences (real PostgreSQL)', () => {
  let teardown: (() => Promise<void>) | undefined;

  beforeAll(async () => { teardown = await setUpTestSchema(); });
  afterAll(async () => { await teardown?.(); });

  it('supports new installs and preserves saved and unset preferences during an upgrade', async () => {
    const pool = getPool();
    const migration = '066_user_lang_ko.sql';
    expect((await pool.query('SELECT name FROM schema_migrations WHERE name = $1', [migration])).rowCount).toBe(1);
    const users = await Promise.all(['en', 'uk', null].map(async (language, index) => {
      const user = await createUser({ email: `language-${index}@example.com`, name: `Reader ${index}`, passwordHash: 'unused', isAdmin: false });
      await pool.query('UPDATE users SET lang = $1 WHERE id = $2', [language, user.id]);
      return { id: user.id, lang: language };
    }));

    // Recreate the preceding constraint and migration ledger in this isolated test schema.
    await pool.query('ALTER TABLE users DROP CONSTRAINT users_lang_check');
    await pool.query("ALTER TABLE users ADD CONSTRAINT users_lang_check CHECK (lang IN ('uk', 'en'))");
    await pool.query('DELETE FROM schema_migrations WHERE name = $1', [migration]);
    expect((await runMigrations(pool)).applied).toEqual([migration]);
    const saved = await pool.query<{ id: string; lang: string | null }>('SELECT id, lang FROM users WHERE id = ANY($1::uuid[]) ORDER BY id', [users.map(user => user.id)]);
    expect(saved.rows).toEqual([...users].sort((a, b) => a.id.localeCompare(b.id)));

    await pool.query('UPDATE users SET lang = $1 WHERE id = $2', ['ko', users[0].id]);
    expect((await pool.query('SELECT lang FROM users WHERE id = $1', [users[0].id])).rows[0].lang).toBe('ko');
    await expect(pool.query('UPDATE users SET lang = $1 WHERE id = $2', ['xx', users[0].id])).rejects.toMatchObject({ code: '23514' });
    expect((await runMigrations(pool)).applied).toEqual([]);
  });

  it('adds Japanese on top of the Korean constraint and keeps saved preferences', async () => {
    const pool = getPool();
    const migration = '068_user_lang_ja.sql';
    expect((await pool.query('SELECT name FROM schema_migrations WHERE name = $1', [migration])).rowCount).toBe(1);
    const users = await Promise.all(['en', 'uk', 'ko', null].map(async (language, index) => {
      const user = await createUser({ email: `language-ja-${index}@example.com`, name: `Japanese reader ${index}`, passwordHash: 'unused', isAdmin: false });
      await pool.query('UPDATE users SET lang = $1 WHERE id = $2', [language, user.id]);
      return { id: user.id, lang: language };
    }));

    // Recreate the preceding constraint and migration ledger in this isolated test schema.
    await pool.query('ALTER TABLE users DROP CONSTRAINT users_lang_check');
    await pool.query("ALTER TABLE users ADD CONSTRAINT users_lang_check CHECK (lang IN ('uk', 'en', 'ko'))");
    await pool.query('DELETE FROM schema_migrations WHERE name = $1', [migration]);
    expect((await runMigrations(pool)).applied).toEqual([migration]);
    const saved = await pool.query<{ id: string; lang: string | null }>('SELECT id, lang FROM users WHERE id = ANY($1::uuid[]) ORDER BY id', [users.map(user => user.id)]);
    expect(saved.rows).toEqual([...users].sort((a, b) => a.id.localeCompare(b.id)));

    await pool.query('UPDATE users SET lang = $1 WHERE id = $2', ['ja', users[0].id]);
    expect((await pool.query('SELECT lang FROM users WHERE id = $1', [users[0].id])).rows[0].lang).toBe('ja');
    await expect(pool.query('UPDATE users SET lang = $1 WHERE id = $2', ['xx', users[0].id])).rejects.toMatchObject({ code: '23514' });
    expect((await runMigrations(pool)).applied).toEqual([]);
  });

  it('adds Spanish, Portuguese and French on top of the Japanese constraint and keeps saved preferences', async () => {
    const pool = getPool();
    const migration = '069_user_lang_es_pt_fr.sql';
    expect((await pool.query('SELECT name FROM schema_migrations WHERE name = $1', [migration])).rowCount).toBe(1);
    const users = await Promise.all(['en', 'uk', 'ko', 'ja', null].map(async (language, index) => {
      const user = await createUser({ email: `language-es-pt-${index}@example.com`, name: `Iberian reader ${index}`, passwordHash: 'unused', isAdmin: false });
      await pool.query('UPDATE users SET lang = $1 WHERE id = $2', [language, user.id]);
      return { id: user.id, lang: language };
    }));

    // Recreate the preceding constraint and migration ledger in this isolated test schema.
    await pool.query('ALTER TABLE users DROP CONSTRAINT users_lang_check');
    await pool.query("ALTER TABLE users ADD CONSTRAINT users_lang_check CHECK (lang IN ('uk', 'en', 'ko', 'ja'))");
    await pool.query('DELETE FROM schema_migrations WHERE name = $1', [migration]);
    expect((await runMigrations(pool)).applied).toEqual([migration]);
    const saved = await pool.query<{ id: string; lang: string | null }>('SELECT id, lang FROM users WHERE id = ANY($1::uuid[]) ORDER BY id', [users.map(user => user.id)]);
    expect(saved.rows).toEqual([...users].sort((a, b) => a.id.localeCompare(b.id)));

    await pool.query('UPDATE users SET lang = $1 WHERE id = $2', ['es', users[0].id]);
    expect((await pool.query('SELECT lang FROM users WHERE id = $1', [users[0].id])).rows[0].lang).toBe('es');
    await pool.query('UPDATE users SET lang = $1 WHERE id = $2', ['pt', users[0].id]);
    expect((await pool.query('SELECT lang FROM users WHERE id = $1', [users[0].id])).rows[0].lang).toBe('pt');
    await pool.query('UPDATE users SET lang = $1 WHERE id = $2', ['fr', users[0].id]);
    expect((await pool.query('SELECT lang FROM users WHERE id = $1', [users[0].id])).rows[0].lang).toBe('fr');
    await expect(pool.query('UPDATE users SET lang = $1 WHERE id = $2', ['xx', users[0].id])).rejects.toMatchObject({ code: '23514' });
    expect((await runMigrations(pool)).applied).toEqual([]);
  });

  it('adds German on top of the French constraint and keeps saved preferences', async () => {
    const pool = getPool();
    const migration = '080_user_lang_de.sql';
    expect((await pool.query('SELECT name FROM schema_migrations WHERE name = $1', [migration])).rowCount).toBe(1);
    const users = await Promise.all(['en', 'uk', 'ko', 'ja', 'es', 'pt', 'fr', null].map(async (language, index) => {
      const user = await createUser({ email: `language-de-${index}@example.com`, name: `German reader ${index}`, passwordHash: 'unused', isAdmin: false });
      await pool.query('UPDATE users SET lang = $1 WHERE id = $2', [language, user.id]);
      return { id: user.id, lang: language };
    }));

    // Recreate the preceding constraint and migration ledger in this isolated test schema.
    await pool.query('ALTER TABLE users DROP CONSTRAINT users_lang_check');
    await pool.query("ALTER TABLE users ADD CONSTRAINT users_lang_check CHECK (lang IN ('uk', 'en', 'ko', 'ja', 'es', 'pt', 'fr'))");
    await pool.query('DELETE FROM schema_migrations WHERE name = $1', [migration]);
    expect((await runMigrations(pool)).applied).toEqual([migration]);
    const saved = await pool.query<{ id: string; lang: string | null }>('SELECT id, lang FROM users WHERE id = ANY($1::uuid[]) ORDER BY id', [users.map(user => user.id)]);
    expect(saved.rows).toEqual([...users].sort((a, b) => a.id.localeCompare(b.id)));

    await pool.query('UPDATE users SET lang = $1 WHERE id = $2', ['de', users[0].id]);
    expect((await pool.query('SELECT lang FROM users WHERE id = $1', [users[0].id])).rows[0].lang).toBe('de');
    await expect(pool.query('UPDATE users SET lang = $1 WHERE id = $2', ['xx', users[0].id])).rejects.toMatchObject({ code: '23514' });
    expect((await runMigrations(pool)).applied).toEqual([]);
  });
});
