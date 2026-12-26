import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { compareSchemaFloor } from './cluster/version.js';
import { runMigrations } from '../db/migrate.js';
import { getPool, query } from './db/pool.js';
import { setUpTestSchema } from './db/testSchema.js';
import {
  __setCredentialsFileForTests,
  getSpaceToken,
  hasSpaceToken,
  importLegacyTokens,
  prepareGitCredentials,
  removeSpaceToken,
  setSpaceToken,
  spaceTokenEnv,
} from './gitCredentials.js';

const FILE = 'git-credentials.json';

describe('git tokens of spaces', () => {
  let teardownSchema: () => Promise<void>;
  let dir: string;
  let file: string;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
  });
  afterAll(() => teardownSchema());
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-git-creds-'));
    file = path.join(dir, FILE);
    __setCredentialsFileForTests(file);
    await query('TRUNCATE space_git_tokens');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    __setCredentialsFileForTests(null);
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** What 0.4.17 writes. */
  const writeFile = (tokens: Record<string, string>) =>
    fs.writeFile(file, JSON.stringify(Object.fromEntries(Object.entries(tokens).map(([space, token]) => [space, { token }])), null, 2), { mode: 0o600 });
  /** What 0.4.17 and its askpass helper read: `creds[space]?.token`. */
  const readFile = async (): Promise<Record<string, string>> =>
    Object.fromEntries(Object.entries(JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, { token: string }>).map(([space, e]) => [space, e.token]));
  const rowsAsText = async () => JSON.stringify(await query(`SELECT t::text AS row, encode(token_enc, 'escape') AS bytes FROM space_git_tokens t ORDER BY space_slug`));

  it('keeps a token encrypted, and never makes a file for it', async () => {
    await setSpaceToken('a', 'tok-plain-1');
    expect(await getSpaceToken('a')).toBe('tok-plain-1');
    await setSpaceToken('a', 'tok-plain-2');
    expect(await getSpaceToken('a')).toBe('tok-plain-2');
    await removeSpaceToken('a');
    expect(await hasSpaceToken('a')).toBe(false);
    expect(await getSpaceToken('a')).toBeNull();
    await setSpaceToken('a', 'tok-plain-1');
    const stored = await rowsAsText();
    for (const token of ['tok-plain-1', 'tok-plain-2']) {
      expect(stored).not.toContain(token);
      expect(stored).not.toContain(Buffer.from(token).toString('hex'));
    }
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('concurrent changes lose nothing, in the database or in the file', async () => {
    for (let round = 0; round < 10; round += 1) {
      await query('TRUNCATE space_git_tokens');
      await writeFile({ a: 'a1', b: 'b1', c: 'c1' });
      await importLegacyTokens();
      await Promise.all([removeSpaceToken('a'), setSpaceToken('b', 'b2'), setSpaceToken('new', 'n1')]);
      expect(await readFile()).toEqual({ b: 'b2', c: 'c1' });
      expect(await Promise.all(['a', 'b', 'c', 'new'].map(getSpaceToken))).toEqual([null, 'b2', 'c1', 'n1']);
    }
    expect(await fs.readdir(dir)).toEqual([FILE]);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });

  describe('moving the file of 0.4.17 to the database', () => {
    it('takes every token once; the file stays as it was for a rollback', async () => {
      await writeFile({ a: 'tok-a', b: 'tok-b' });
      const before = await fs.readFile(file, 'utf8');
      expect(await importLegacyTokens()).toEqual({ imported: 2, removed: 0, dropped: 0 });
      const rows = await rowsAsText();
      expect(rows).not.toMatch(/tok-[ab]/);
      expect(await Promise.all(['a', 'b'].map(getSpaceToken))).toEqual(['tok-a', 'tok-b']);
      expect(await importLegacyTokens()).toEqual({ imported: 0, removed: 0, dropped: 0 });
      expect(await rowsAsText()).toBe(rows);
      expect(await fs.readFile(file, 'utf8')).toBe(before);
    });

    it('two starts at once take each token once', async () => {
      await writeFile({ a: 'tok-a', b: 'tok-b' });
      const results = await Promise.all([importLegacyTokens(), importLegacyTokens(), importLegacyTokens()]);
      expect(results.map((r) => r.imported).sort()).toEqual([0, 0, 2]);
      expect(await Promise.all(['a', 'b'].map(getSpaceToken))).toEqual(['tok-a', 'tok-b']);
    });

    it('a start that dies half-way leaves nothing half done, and the next one finishes', async () => {
      await writeFile({ a: 'tok-a', b: 'tok-b' });
      await query(`CREATE FUNCTION fail_on_b() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.space_slug = 'b' THEN RAISE EXCEPTION 'connection lost'; END IF; RETURN NEW; END $$`);
      await query('CREATE TRIGGER fail_on_b BEFORE INSERT ON space_git_tokens FOR EACH ROW EXECUTE FUNCTION fail_on_b()');
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await prepareGitCredentials(); // does not stop the server
      } finally {
        await query('DROP FUNCTION fail_on_b() CASCADE');
      }
      expect(logged.mock.calls.flat().join(' ')).toMatch(/next start tries again: connection lost/);
      expect(await query('SELECT * FROM space_git_tokens')).toEqual([]);
      expect(await readFile()).toEqual({ a: 'tok-a', b: 'tok-b' });
      await importLegacyTokens();
      expect(await Promise.all(['a', 'b'].map(getSpaceToken))).toEqual(['tok-a', 'tok-b']);
    });

    it('a removed or replaced token leaves the file at once and never comes back, even from a stale copy of the file', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await writeFile({ gone: 'tok-gone', changed: 'tok-old', kept: 'tok-kept' });
      const stale = await fs.readFile(file, 'utf8');
      await importLegacyTokens();
      await removeSpaceToken('gone');
      await setSpaceToken('changed', 'tok-new');
      expect(await readFile()).toEqual({ changed: 'tok-new', kept: 'tok-kept' });
      await importLegacyTokens();
      expect(await hasSpaceToken('gone')).toBe(false);

      await fs.writeFile(file, stale); // an old process finishing its own rewrite, a restored backup
      expect(await importLegacyTokens()).toEqual({ imported: 0, removed: 0, dropped: 2 });
      expect(await readFile()).toEqual({ kept: 'tok-kept' });
      expect(await Promise.all(['gone', 'changed', 'kept'].map(getSpaceToken))).toEqual([null, 'tok-new', 'tok-kept']);
      // Given again on purpose, the same token is in use again.
      await setSpaceToken('gone', 'tok-gone');
      expect(await importLegacyTokens()).toEqual({ imported: 0, removed: 0, dropped: 0 });
      expect(await getSpaceToken('gone')).toBe('tok-gone');
    });

    it('a token removed before it was moved does not come back either', async () => {
      await writeFile({ a: 'tok-a' });
      await removeSpaceToken('a');
      expect(await readFile()).toEqual({});
      await writeFile({ a: 'tok-a' });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await importLegacyTokens();
      expect(await hasSpaceToken('a')).toBe(false);
    });

    it('after a rollback and a new upgrade, what the older version changed in between wins', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await writeFile({ same: 's', rotated: 'r1', removed: 'x' });
      await importLegacyTokens();
      await setSpaceToken('database-only', 'd');
      await writeFile({ same: 's', rotated: 'r2', added: 'n' }); // 0.4.17 ran for a while
      expect(await importLegacyTokens()).toEqual({ imported: 2, removed: 1, dropped: 0 });
      expect(await Promise.all(['same', 'rotated', 'removed', 'added', 'database-only'].map(getSpaceToken))).toEqual(['s', 'r2', null, 'n', 'd']);
    });

    it('a file that is gone removes no token, and neither does a new one an older version starts', async () => {
      await writeFile({ a: 'tok-a' });
      await importLegacyTokens();
      await fs.rm(file);
      await importLegacyTokens();
      await writeFile({ b: 'tok-b' });
      await importLegacyTokens();
      expect(await Promise.all(['a', 'b'].map(getSpaceToken))).toEqual(['tok-a', 'tok-b']);
    });

    it('a file that cannot be parsed loses nothing, is named in the log without its content, and stops only the spaces in it', async () => {
      await setSpaceToken('fine', 'tok-fine');
      await fs.writeFile(file, '{"a": {"token": "tok-in-broken-file"');
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      await prepareGitCredentials();
      expect(await getSpaceToken('fine')).toBe('tok-fine');
      expect((await spaceTokenEnv('a')).FOLIO_ASKPASS_ERROR).toMatch(/could not be read/);
      await expect(removeSpaceToken('a')).rejects.toThrow(/not valid JSON/); // it may still be in there
      expect(logged.mock.calls.flat().join(' ')).toMatch(/git-credentials\.json is not valid JSON/);
      expect(logged.mock.calls.flat().join(' ')).not.toContain('tok-in-broken-file');
      await writeFile({ a: 'tok-a' }); // repaired while the server runs
      expect(await getSpaceToken('a')).toBe('tok-a');
    });
  });

  describe('FOLIO_SECRET', () => {
    it('not set: the start goes on, the space says why, nothing is lost, and the next start with one moves the tokens', async () => {
      await writeFile({ a: 'tok-a' });
      vi.stubEnv('FOLIO_SECRET', '');
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      await prepareGitCredentials();
      expect(logged.mock.calls.flat().join(' ')).toMatch(/FOLIO_SECRET is not set: the git tokens of 1 space/);
      expect(await hasSpaceToken('a')).toBe(true);
      expect(await spaceTokenEnv('a')).toEqual({ FOLIO_ASKPASS_ERROR: expect.stringMatching(/FOLIO_SECRET is not set/) });
      expect(await spaceTokenEnv('without-a-token')).toEqual({});
      await expect(setSpaceToken('b', 'tok-b')).rejects.toThrow(/FOLIO_SECRET is not configured/);
      expect(await readFile()).toEqual({ a: 'tok-a' });
      vi.unstubAllEnvs();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      await prepareGitCredentials();
      expect(await getSpaceToken('a')).toBe('tok-a');
    });

    it('changed: tokens still in the file are encrypted again, one only in the database is kept and explained', async () => {
      await writeFile({ a: 'tok-a' });
      await importLegacyTokens();
      await setSpaceToken('database-only', 'tok-d');
      vi.stubEnv('FOLIO_SECRET', 'another secret');
      expect((await spaceTokenEnv('a')).FOLIO_ASKPASS_ERROR).toMatch(/not the one it was saved with/);
      await importLegacyTokens();
      expect(await getSpaceToken('a')).toBe('tok-a');
      expect(await hasSpaceToken('database-only')).toBe(true);
      await expect(getSpaceToken('database-only')).rejects.toThrow(/Restore the former FOLIO_SECRET, or replace the token/);
      vi.unstubAllEnvs();
      expect(await getSpaceToken('database-only')).toBe('tok-d');
    });
  });
});

describe('migration 086 leaves room for 085', () => {
  let teardownSchema: () => Promise<void>;
  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
  });
  afterAll(() => teardownSchema());

  it('a file with a lower number that arrives later is applied', async () => {
    // 082 replaces its function and trigger, so it can stand in for the late file.
    const late = '082_access_change_notify.sql';
    await query('DELETE FROM schema_migrations WHERE name = $1', [late]);
    expect((await runMigrations(getPool())).applied).toEqual([late]);
    expect((await runMigrations(getPool())).applied).toEqual([]);
  });

  it('the version gate counts it as newer', () => {
    const without = { migrationCount: 85, maxMigration: '086_space_git_tokens.sql' };
    const withIt = { migrationCount: 86, maxMigration: '086_space_git_tokens.sql' };
    const floor = (v: typeof without) => ({ appliedMigrationCount: v.migrationCount, appliedMaxMigration: v.maxMigration });
    expect(compareSchemaFloor(withIt, floor(without))).toBeGreaterThan(0); // has something to apply
    expect(compareSchemaFloor(without, floor(withIt))).toBeLessThan(0); // outdated once it is applied
    // 0.4.17 on a database with 086.
    expect(compareSchemaFloor({ migrationCount: 84, maxMigration: '084_page_files.sql' }, floor(without))).toBeLessThan(0);
  });
});
