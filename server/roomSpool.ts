/**
 * Room states on disk, for the one case ydoc_state cannot take them: a last save (a closing room, a shutdown) wrote the
 * page's file while PostgreSQL was out of reach. Without the state the next process would open the page from the older
 * snapshot plus the file, and re-create what was typed in the outage as new operations; a tab that is still open then
 * brings its own operations for the same text, and the text is there twice.
 *
 * data/room-spool, one file per page, beside data/repos and never inside a repository: not scanned, committed or served.
 * An entry holds page text (also of restricted pages), so only the owner of the process may read it (0700/0600), its name
 * is a hash of the page id, and nothing of its content is ever logged.
 *
 * An entry changes no page: it is only used while the page's file holds the very text the entry was written with, and
 * nothing newer is in the database (collab.ts, resumeSpooled). So an entry that is late, foreign or left behind is
 * harmless. That is also what makes it safe on a volume several processes share: a file is replaced by a rename, so a
 * reader finds a whole entry, and an entry of a room older than the row's epoch is dropped.
 *
 * In cluster mode only the pod that holds the lease reads, writes or deletes here.
 */
import { createHash } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as cluster from './cluster/index.js';
import { REPOS_DIR } from './reposDir.js';

export interface SpooledState {
  pageId: string;
  /** Hash of the page's file as the save left it: docHash, tableHash or boardSceneHash. */
  fileHash: string;
  /** The room's number (ydoc_state.room_epoch). */
  epoch: number;
  /** The index update of that file is still owed. */
  indexBehind: boolean;
  state: Uint8Array;
}

const MAGIC = 'folio-room-spool-1';
const SUFFIX = '.room';
/** Beside an entry: one byte for each time it was taken, so that a try that ended the process counts too. */
const TRIES = '.tries';
/**
 * An entry taken this often without its state reaching the database is given up. It may be what ends the process, or
 * blocks it past its lease, and then the next one meets it again; the page's file has the text anyway.
 */
const MAX_TRIES = 3;
/** Enough for the digest and the header of an entry. */
const HEAD_BYTES = 8 * 1024;
const DIGEST_BYTES = 32;
/** A larger state is not spooled, and nothing is once the directory holds the total: a full volume would stop every save. */
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
/** As long as page_text_backups are kept. */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** A temporary file older than this belongs to no write in progress. */
const ORPHAN_TEMP_AGE_MS = 60_000;

let dir = path.join(path.dirname(REPOS_DIR), 'room-spool');
let limits = { entry: MAX_ENTRY_BYTES, total: MAX_TOTAL_BYTES };
/** Tests only. */
export function setRoomSpoolForTests(opts: { dir?: string; limits?: { entry: number; total: number } }): void {
  if (opts.dir) dir = opts.dir;
  usage = undefined;
  limits = opts.limits ?? { entry: MAX_ENTRY_BYTES, total: MAX_TOTAL_BYTES };
}

/** A fenced pod, or work of an earlier lease generation, must not touch what the new leader may be using. */
function mayUse(): boolean {
  return !cluster.isClusterMode() || cluster.getHeldLease() !== null;
}

const nameOf = (pageId: string): string => createHash('sha256').update(pageId).digest('hex') + SUFFIX;
const fileOf = (pageId: string): string => path.join(dir, nameOf(pageId));
const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.name : 'unknown error');

/** Writes and deletes of one page run one after the other, in the order they were asked for. */
const queues = new Map<string, Promise<unknown>>();
function queued<T>(pageId: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(pageId) ?? Promise.resolve()).then(fn);
  const tail = run.catch(() => undefined).finally(() => {
    if (queues.get(pageId) === tail) queues.delete(pageId);
  });
  queues.set(pageId, tail);
  return run;
}

/** Resolves when the writes and deletes asked for so far are done. */
export async function spoolSettled(): Promise<void> {
  await Promise.all([...queues.values()]);
}

function encode({ state, ...header }: SpooledState): Buffer {
  const head = Buffer.from(JSON.stringify({ magic: MAGIC, ...header }), 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(head.length);
  const body = Buffer.concat([length, head, state]);
  return Buffer.concat([createHash('sha256').update(body).digest(), body]);
}

/** Undefined for anything but a whole entry of `pageId`. */
function decode(raw: Buffer, pageId: string): SpooledState | undefined {
  const body = raw.subarray(DIGEST_BYTES);
  if (body.length < 4 || !createHash('sha256').update(body).digest().equals(raw.subarray(0, DIGEST_BYTES))) return undefined;
  const headEnd = 4 + body.readUInt32BE(0);
  try {
    const { magic, ...header } = JSON.parse(body.subarray(4, headEnd).toString('utf8')) as Omit<SpooledState, 'state'> & { magic: string };
    if (magic !== MAGIC || header.pageId !== pageId || typeof header.fileHash !== 'string' || !Number.isSafeInteger(header.epoch)) return undefined;
    return { ...header, indexBehind: header.indexBehind === true, state: new Uint8Array(body.subarray(headEnd)) };
  } catch {
    return undefined;
  }
}

/** The bytes in the directory, read again every few seconds: a shutdown writes an entry for each open page, all at once. */
let usage: { at: number; bytes: Promise<number> } | undefined;
const USAGE_FRESH_MS = 5_000;
async function reserveBytes(bytes: number): Promise<boolean> {
  if (!usage || Date.now() - usage.at > USAGE_FRESH_MS) {
    const sum = async (): Promise<number> => {
      let total = 0;
      for (const name of await fs.readdir(dir)) total += (await fs.stat(path.join(dir, name)).catch(() => undefined))?.size ?? 0;
      return total;
    };
    usage = { at: Date.now(), bytes: sum() };
  }
  const current = usage;
  // One after the other on the same sum: nothing is awaited between reading it and adding to it.
  const fits = current.bytes.then((used) => used + bytes <= limits.total);
  current.bytes = Promise.all([current.bytes, fits]).then(([used, ok]) => (ok ? used + bytes : used));
  return fits;
}

/** Keeps `entry`, replacing the page's older one. Never throws; `false`: not kept (an older entry stays, and its hash tells whether it still counts). */
export function writeSpool(entry: SpooledState): Promise<boolean> {
  return queued(entry.pageId, async () => {
    if (!mayUse()) return false;
    const target = fileOf(entry.pageId);
    const tmp = `${target}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      const bytes = encode(entry);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      if (bytes.length > limits.entry || !(await reserveBytes(bytes.length))) throw new Error('over the size limit');
      await fs.writeFile(tmp, bytes, { flag: 'wx', mode: 0o600 });
      // The lease may have gone while the bytes were written.
      if (!mayUse()) throw new Error('the lease is gone');
      await fs.rm(target + TRIES, { force: true });
      await fs.rename(tmp, target);
      return true;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[collab] could not keep the room state of ${entry.pageId} on disk: ${err instanceof Error && !(err as NodeJS.ErrnoException).code ? err.message : codeOf(err)}`);
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      return false;
    }
  });
}

/** The page's entry; undefined when there is none, or none this process may use. Each call counts as a try (MAX_TRIES). A damaged entry, or one given up, is deleted. */
export function readSpool(pageId: string): Promise<SpooledState | undefined> {
  return queued(pageId, async () => {
    if (!mayUse()) return undefined;
    const file = fileOf(pageId);
    try {
      const stat = await fs.stat(file);
      const tries = (await fs.stat(file + TRIES).catch(() => undefined))?.size ?? 0;
      if (tries >= MAX_TRIES) {
        // eslint-disable-next-line no-console
        console.error(`[collab] the room state of ${pageId} kept on disk could not be stored in ${tries} tries; it is given up, and the page opens from the database and its file`);
      } else if (Date.now() - stat.mtimeMs <= MAX_AGE_MS && stat.size <= MAX_ENTRY_BYTES) {
        // Before anything is done with it. On a full disk the try is not counted, and goes on.
        await fs.appendFile(file + TRIES, '.', { mode: 0o600 }).catch(() => undefined);
        const entry = decode(await fs.readFile(file), pageId);
        if (entry) return entry;
        // eslint-disable-next-line no-console
        console.error(`[collab] the room state of ${pageId} kept on disk is damaged; it is dropped, and the page opens from the database and its file`);
      }
      if (mayUse()) await removeEntry(file);
    } catch (err) {
      // eslint-disable-next-line no-console
      if (codeOf(err) !== 'ENOENT') console.error(`[collab] could not read the room state of ${pageId} kept on disk: ${codeOf(err)}`);
    }
    return undefined;
  });
}

async function removeEntry(file: string): Promise<void> {
  await fs.rm(file, { force: true });
  await fs.rm(file + TRIES, { force: true });
}

/** Never throws: an entry that stays behind is older than the row by then, and is dropped when it is read. */
export function dropSpool(pageId: string): Promise<void> {
  return queued(pageId, async () => {
    if (!mayUse()) return;
    await removeEntry(fileOf(pageId)).catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`[collab] could not delete the room state of ${pageId} kept on disk: ${codeOf(err)}`);
    });
  });
}

export function isSpooled(pageId: string): boolean {
  return fsSync.existsSync(fileOf(pageId));
}

/** The pages that have an entry, and its size. Deletes what is no whole entry, is too old, or is a temporary file a crash left. */
export async function spooledPages(): Promise<{ pageId: string; size: number }[]> {
  const pages: { pageId: string; size: number }[] = [];
  if (!mayUse()) return pages;
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    const file = path.join(dir, name);
    if (name.endsWith(TRIES) && fsSync.existsSync(file.slice(0, -TRIES.length))) continue;
    try {
      const { mtimeMs, size } = await fs.stat(file);
      const age = Date.now() - mtimeMs;
      if (name.endsWith(SUFFIX)) {
        const pageId = age <= MAX_AGE_MS && size <= MAX_ENTRY_BYTES ? pageIdIn(await readHead(file)) : undefined;
        if (pageId !== undefined && nameOf(pageId) === name) {
          pages.push({ pageId, size });
          continue;
        }
      } else if (age < ORPHAN_TEMP_AGE_MS) continue;
      if (mayUse()) await removeEntry(file);
    } catch (err) {
      // eslint-disable-next-line no-console
      if (codeOf(err) !== 'ENOENT') console.error(`[collab] could not look at a room state kept on disk (${name}): ${codeOf(err)}`);
    }
  }
  return pages;
}

async function readHead(file: string): Promise<Buffer> {
  const handle = await fs.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function pageIdIn(raw: Buffer): string | undefined {
  try {
    const headEnd = DIGEST_BYTES + 4 + raw.readUInt32BE(DIGEST_BYTES);
    const { pageId } = JSON.parse(raw.subarray(DIGEST_BYTES + 4, headEnd).toString('utf8')) as { pageId: unknown };
    return typeof pageId === 'string' ? pageId : undefined;
  } catch {
    return undefined;
  }
}
