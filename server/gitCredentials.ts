/**
 * Per-space git tokens: in PostgreSQL (space_git_tokens), encrypted with FOLIO_SECRET like the personal ones, never in
 * the clone's own .git/config, never logged. git gets one through the askpass helper of the image (server/askpass.mjs),
 * in the environment of the one process that needs it (server/git.ts, remoteAuthEnv).
 *
 * Until 0.4.17 they were in data/system/git-credentials.json, in plain text. That file stays for this release so that a
 * rollback finds its tokens:
 *  - each start copies into the database what the file has and the database has not (importLegacyTokens);
 *  - a token replaced or removed here is replaced or removed in the file too, so no stale one stays on disk;
 *  - a space that had no entry in the file never gets one: its token is in the database only.
 * So at any start a difference between the two was made by an older version after a rollback, and the file wins. The
 * exception is a token retired here that is back in the file (an old process wrote its copy late, a backup was
 * restored): `retired` remembers it, and it is dropped instead.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { PoolClient } from 'pg';
import { spaceQuery, spaceTx } from './cluster/spaceTx.js';
import { query, withTransaction } from './db/pool.js';
import { HttpError } from './errors.js';
import { decryptSecret, encryptSecret, hasSecretConfigured, secretFingerprint } from './secretCrypto.js';

export const ASKPASS_SCRIPT = path.join(import.meta.dirname, 'askpass.mjs');
const LEGACY_FILE = path.resolve(import.meta.dirname, '../data/system/git-credentials.json');
/** How many retired tokens a space remembers. */
const MAX_RETIRED = 20;

type LegacyTokens = Record<string, { token?: unknown }>;

interface TokenRow {
  space_slug: string;
  token_enc: Buffer | null;
  retired: string[];
  in_legacy_file: boolean;
}

/** The space has a token and it cannot be used. The message is for the space's administrator (last_error of its sync). */
export class GitTokenUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitTokenUnavailableError';
  }
}
const NO_SECRET = 'this space has a git token, but FOLIO_SECRET is not set on this server, so it cannot be used. Set FOLIO_SECRET and restart Folio.';
const WRONG_SECRET =
  "the git token of this space cannot be decrypted: FOLIO_SECRET is not the one it was saved with. Restore the former FOLIO_SECRET, or replace the token in the space's git settings.";

// ---------------------------------------------------------------------------
// The file of 0.4.17 and older
// ---------------------------------------------------------------------------

let legacyFile = LEGACY_FILE;

/** Test-only. Pass null to restore the real data/system/git-credentials.json. */
export function __setCredentialsFileForTests(file: string | null): void {
  legacyFile = file ?? LEGACY_FILE;
}

/** null = there is no file. A file that cannot be read or parsed throws: whatever tokens it holds must not be taken for none. */
async function readLegacyFile(): Promise<LegacyTokens | null> {
  let raw: string;
  try {
    raw = await fs.readFile(legacyFile, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined; // the parser's message quotes the text, which is made of tokens
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${legacyFile} is not valid JSON: repair it, or move it away`);
  return parsed as LegacyTokens;
}

/** A reader (an older process, its askpass) sees the old file or the new one, never a half-written one. */
async function writeLegacyFile(tokens: LegacyTokens): Promise<void> {
  const tmp = `${legacyFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 });
    await fs.rename(tmp, legacyFile);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function legacyToken(tokens: LegacyTokens | null, space: string): string | null {
  const token = tokens && Object.hasOwn(tokens, space) ? tokens[space]?.token : undefined;
  return typeof token === 'string' && token ? token : null;
}

// ---------------------------------------------------------------------------
// The database
// ---------------------------------------------------------------------------

async function readRow(space: string): Promise<TokenRow | undefined> {
  return (await query<TokenRow>('SELECT space_slug, token_enc, retired, in_legacy_file FROM space_git_tokens WHERE space_slug = $1', [space]))[0];
}

/**
 * Every change of tokens, one at a time across processes: it rewrites the whole file, and two interleaved rewrites
 * would drop one's change. The rows are written before the file and committed after it, so a file that cannot be
 * written changes nothing.
 */
function changingTokens<T>(begin: typeof withTransaction, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  return begin(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('folio:git-tokens:' || COALESCE(current_schema(), ''), 0))`);
    return fn(client);
  });
}

const SAVE_ROW = `INSERT INTO space_git_tokens (space_slug, token_enc, retired, in_legacy_file) VALUES ($1, $2, $3, $4)
     ON CONFLICT (space_slug) DO UPDATE SET token_enc = EXCLUDED.token_enc, retired = EXCLUDED.retired, in_legacy_file = EXCLUDED.in_legacy_file, updated_at = now()`;
const rowValues = (row: TokenRow) => [row.space_slug, row.token_enc, row.retired, row.in_legacy_file];

async function saveRow(row: TokenRow): Promise<void> {
  await spaceQuery(row.space_slug, SAVE_ROW, rowValues(row));
}

const fingerprint = (space: string, token: string): string => secretFingerprint('git-token-retired', `${space}\0${token}`);

/** The row's token; null when it has none or it cannot be decrypted. */
function tokenOf(row: TokenRow | undefined): string | null {
  if (!row?.token_enc) return null;
  try {
    return decryptSecret(row.token_enc);
  } catch {
    return null;
  }
}

/** `retired` with the `former` tokens added and `current` taken out: a token given again is in use again. */
function retire(row: TokenRow | undefined, space: string, former: ReadonlyArray<string | null>, current: string | null): string[] {
  const retired = new Set(row?.retired);
  if (!hasSecretConfigured()) return [...retired];
  for (const token of former) if (token) retired.add(fingerprint(space, token));
  if (current) retired.delete(fingerprint(space, current));
  return [...retired].slice(-MAX_RETIRED);
}

/** Before any other work of an operation that ends in setSpaceToken: without FOLIO_SECRET a token is refused, never stored as it is. */
export function assertGitTokenCanBeStored(): void {
  if (!hasSecretConfigured()) {
    throw new HttpError(500, 'FOLIO_SECRET is not configured on this server, so a git token cannot be stored securely. Contact an administrator.');
  }
}

export async function setSpaceToken(space: string, token: string): Promise<void> {
  assertGitTokenCanBeStored();
  await changingTokens((change) => spaceTx(space, change), async () => {
    const row = await readRow(space);
    const file = await readLegacyFile();
    const inFile = file !== null && Object.hasOwn(file, space);
    await saveRow({
      space_slug: space,
      token_enc: encryptSecret(token),
      retired: retire(row, space, [tokenOf(row), legacyToken(file, space)], token),
      in_legacy_file: inFile,
    });
    if (inFile && legacyToken(file, space) !== token) await writeLegacyFile({ ...file, [space]: { token } });
  });
}

export async function removeSpaceToken(space: string): Promise<void> {
  await changingTokens((change) => spaceTx(space, change), async () => {
    const row = await readRow(space);
    const file = await readLegacyFile();
    const inFile = file !== null && Object.hasOwn(file, space);
    if (!row?.token_enc && !inFile) return;
    await saveRow({ space_slug: space, token_enc: null, retired: retire(row, space, [tokenOf(row), legacyToken(file, space)], null), in_legacy_file: false });
    if (inFile) {
      const { [space]: _removed, ...rest } = file;
      await writeLegacyFile(rest);
    }
  });
}

/** Whether git should be given the askpass helper for this space. True also for a token that cannot be used: the helper then says why. */
export async function hasSpaceToken(space: string): Promise<boolean> {
  const row = await readRow(space);
  if (row) return row.token_enc !== null;
  try {
    return legacyToken(await readLegacyFile(), space) !== null;
  } catch {
    return true;
  }
}

/** Server-side only, for git's askpass. null = the space has none; GitTokenUnavailableError = it has one that cannot be used. */
export async function getSpaceToken(space: string): Promise<string | null> {
  let row = await readRow(space);
  if (!row) {
    // Not imported: no FOLIO_SECRET at start, a file that could not be read then, or an older process added it since.
    let waiting: string | null;
    try {
      waiting = legacyToken(await readLegacyFile(), space);
      if (waiting && hasSecretConfigured()) {
        await importLegacyTokens();
        row = await readRow(space);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[git] could not move the git tokens of spaces to the database:', (err as Error).message);
      throw new GitTokenUnavailableError('the git tokens saved by an older version of Folio could not be read. An administrator finds the reason in the server log.');
    }
    if (waiting && !row) throw new GitTokenUnavailableError(NO_SECRET);
  }
  if (!row?.token_enc) return null;
  if (!hasSecretConfigured()) throw new GitTokenUnavailableError(NO_SECRET);
  const token = tokenOf(row);
  if (token === null) throw new GitTokenUnavailableError(WRONG_SECRET);
  return token;
}

/** What askpass needs to answer for the space, for the environment of one git process. */
export async function spaceTokenEnv(space: string): Promise<NodeJS.ProcessEnv> {
  try {
    const token = await getSpaceToken(space);
    return token ? { FOLIO_ONEOFF_TOKEN: token } : {};
  } catch (err) {
    if (err instanceof GitTokenUnavailableError) return { FOLIO_ASKPASS_ERROR: err.message };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

export interface LegacyImport {
  imported: number;
  /** Tokens an older version removed while it ran after a rollback. */
  removed: number;
  /** Retired tokens found in the file again and dropped from it. */
  dropped: number;
}

/**
 * Brings the database up to the file (see the header). One transaction under the lock: a process killed half-way leaves
 * nothing behind, a second one waits and then finds nothing to do. A missing file is not a sign that tokens were
 * removed. A row that no longer decrypts (FOLIO_SECRET changed) is encrypted again from the file.
 */
export async function importLegacyTokens(): Promise<LegacyImport> {
  const result: LegacyImport = { imported: 0, removed: 0, dropped: 0 };
  // Every space at once, at the start: no one space to name.
  await changingTokens(withTransaction, async (client) => {
    const save = (row: TokenRow) => client.query(SAVE_ROW, rowValues(row));
    const file = await readLegacyFile();
    if (!file) {
      // From here on the file, should an older version make a new one, says nothing about these spaces.
      await client.query('UPDATE space_git_tokens SET in_legacy_file = false WHERE in_legacy_file');
      return;
    }
    const rows = new Map((await client.query<TokenRow>('SELECT space_slug, token_enc, retired, in_legacy_file FROM space_git_tokens')).rows.map((r) => [r.space_slug, r]));
    const kept = { ...file };
    for (const space of Object.keys(file)) {
      const token = legacyToken(file, space);
      if (!token || space.includes('\0')) continue;
      const row = rows.get(space);
      const current = tokenOf(row);
      if (current === token) {
        if (!row!.in_legacy_file) await save({ ...row!, in_legacy_file: true });
      } else if (row?.retired.includes(fingerprint(space, token))) {
        delete kept[space];
        if (row.in_legacy_file) await save({ ...row, in_legacy_file: false });
        result.dropped += 1;
        // eslint-disable-next-line no-console
        console.warn(`[git] a token of space "${space}" that was replaced or removed is back in ${path.basename(legacyFile)}: ignored and deleted there`);
      } else {
        await save({ space_slug: space, token_enc: encryptSecret(token), retired: retire(row, space, [current], token), in_legacy_file: true });
        result.imported += 1;
      }
    }
    for (const row of rows.values()) {
      if (!row.in_legacy_file || !row.token_enc || Object.hasOwn(file, row.space_slug)) continue;
      await save({ ...row, token_enc: null, retired: retire(row, row.space_slug, [tokenOf(row)], null), in_legacy_file: false });
      result.removed += 1;
      // eslint-disable-next-line no-console
      console.warn(`[git] the token of space "${row.space_slug}" was removed by an older version of Folio: removed here too`);
    }
    if (result.dropped > 0) await writeLegacyFile(kept);
  });
  return result;
}

/** Once per start, by the process that owns data/. Never throws: a problem with tokens is reported by the spaces that need one. */
export async function prepareGitCredentials(): Promise<void> {
  /* eslint-disable no-console */
  await ensureAskpassScript().catch((err: Error) => console.error(`[git] ${err.message}`));
  try {
    if (!hasSecretConfigured()) {
      const waiting = Object.keys((await readLegacyFile()) ?? {}).length;
      if (waiting > 0) console.error(`[git] FOLIO_SECRET is not set: the git tokens of ${waiting} space(s) cannot be moved to the database, and these spaces cannot sync. Set FOLIO_SECRET and restart Folio.`);
      return;
    }
    const { imported, removed, dropped } = await importLegacyTokens();
    if (imported + removed + dropped > 0) console.log(`[git] tokens of spaces from ${path.basename(legacyFile)}: ${imported} moved to the database, ${removed} removed, ${dropped} outdated dropped`);
  } catch (err) {
    console.error('[git] could not move the git tokens of spaces to the database; the next start tries again:', (err as Error).message);
  }
  /* eslint-enable no-console */
}

/** The askpass helper's path, once it is known that git can run it. */
export async function ensureAskpassScript(): Promise<string> {
  await fs.access(ASKPASS_SCRIPT, fs.constants.X_OK).catch(() => {
    throw new Error(`${ASKPASS_SCRIPT} is missing or not executable, so git cannot sign in to remotes: restore it, mode 755`);
  });
  return ASKPASS_SCRIPT;
}
