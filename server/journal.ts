/**
 * Journal / daily notes of a space (migration 072, public issue #67; contract: shared/journal.ts).
 *
 * A day page is `<folder>/YYYY-MM-DD.md`. The folder and the optional template are settings of the space
 * (`spaces.journal_folder` / `journal_template`, NULL folder = off). Everything else is the ordinary page
 * machinery: a page made from the built-in content is storage.createPage with the date as file stem, one made
 * from a template is storage.createFromTemplate with {{date}} set to the requested day.
 *
 * Get-or-create is serialized per (space, date) inside this process, on top of the space lock the two storage
 * creators take themselves (that lock is not re-entrant, so it cannot also wrap the lookup).
 */
import * as nodePath from 'node:path';
import type { User } from '../shared/contracts.js';
import { DEFAULT_JOURNAL_FOLDER, MAX_JOURNAL_FOLDER_LENGTH, MAX_JOURNAL_RANGE_DAYS, isJournalDate, type JournalDay, type JournalSettings } from '../shared/journal.js';
import { isAgentPath } from './agentPath.js';
import * as session from './auth/session.js';
import { query, queryOne, type Query } from './db/pool.js';
import { HttpError, badRequest, conflict, notFound } from './errors.js';
import { liveCopyContent } from './copyScope.js';
import { compileScanIgnore } from './scanIgnore.js';
import { recordPageChange, snapshotPageChange } from './pageChanges.js';
import * as gitSync from './gitSync.js';
import * as storage from './storage.js';
import { substituteTemplate } from './templateVars.js';
import { removeRepoPath } from './cluster/lateWrite.js';

export { DEFAULT_JOURNAL_FOLDER };

/** The folder as stored: a relative path of plain folder names. Throws 400 for anything else. */
export function normalizeJournalFolder(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw badRequest('the journal folder must not be empty');
  if (trimmed.length > MAX_JOURNAL_FOLDER_LENGTH) throw badRequest('the journal folder is too long');
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-z]:/i.test(trimmed)) throw badRequest('the journal folder must be a path inside the space, without a leading slash');
  if (trimmed.includes('\\')) throw badRequest('the journal folder must not contain a backslash');
  const segments = trimmed.split('/').map((s) => s.trim());
  // A trailing slash is fine ("journal/"); an empty segment in the middle is not.
  if (segments[segments.length - 1] === '') segments.pop();
  if (segments.length === 0 || segments.some((s) => s === '')) throw badRequest('the journal folder is not a valid path');
  for (const seg of segments) {
    if (seg === '.' || seg === '..') throw badRequest('the journal folder must not contain . or ..');
    // Hidden folders are never indexed (and `.agent` is the assistant's own).
    if (seg.startsWith('.')) throw badRequest('the journal folder must not contain a hidden (dot) folder');
    if (seg.toLowerCase() === 'assets') throw badRequest('the journal folder must not contain a folder named assets (the scan keeps it for attachments, not pages)');
    if (Buffer.byteLength(seg, 'utf8') > 240) throw badRequest('a folder name of the journal folder is too long');
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f:*?"<>|#%^[\]]/.test(seg)) throw badRequest('the journal folder holds a character a folder name cannot have');
  }
  const folder = storage.normalizePageParentDir(segments.join('/'));
  if (isAgentPath(folder)) throw badRequest('the journal cannot live in .agent');
  if (storage.isUnderTemplates(folder)) throw badRequest('the journal cannot live in the templates folder');
  return folder;
}

interface JournalRow {
  journal_folder: string | null;
  journal_template: string | null;
}

export async function getJournal(space: string): Promise<JournalSettings | null> {
  const row = await queryOne<JournalRow>('SELECT journal_folder, journal_template FROM spaces WHERE slug = $1', [space]);
  if (!row) throw notFound('space');
  return row.journal_folder === null ? null : { folder: row.journal_folder, ...(row.journal_template ? { template: row.journal_template } : {}) };
}

/** Settings of every space whose journal is on, by slug (SpaceInfo.journal). */
export async function journalSettingsBySpace(): Promise<Map<string, JournalSettings>> {
  const rows = await query<JournalRow & { slug: string }>('SELECT slug, journal_folder, journal_template FROM spaces WHERE journal_folder IS NOT NULL');
  return new Map(rows.map((r) => [r.slug, { folder: r.journal_folder!, ...(r.journal_template ? { template: r.journal_template } : {}) }]));
}

/** The scan must index pages of `folder`: not under a top-level entry the space's own ignore list (or the defaults) skips. */
async function requireIndexedFolder(space: string, folder: string): Promise<void> {
  const row = await queryOne<{ scan_ignore: string[] | null }>('SELECT scan_ignore FROM spaces WHERE slug = $1', [space]);
  if (compileScanIgnore(row?.scan_ignore)(folder.split('/')[0], true)) throw badRequest('the journal folder is in the space\'s ignore list (indexing settings): the scan would not show its pages');
}

/** Turns the journal on/off (`folder` null) and sets its template. Returns the previous settings. */
export async function setJournal(space: string, input: { folder: string | null; template?: string | null }): Promise<{ previous: JournalSettings | null; current: JournalSettings | null }> {
  const previous = await getJournal(space);
  if (input.folder === null) {
    await query('UPDATE spaces SET journal_folder = NULL, journal_template = NULL WHERE slug = $1', [space]);
    return { previous, current: null };
  }
  const folder = normalizeJournalFolder(input.folder);
  await requireIndexedFolder(space, folder);
  let template: string | null = null;
  if (input.template) {
    const entry = await storage.getEntry(input.template);
    if (!entry || entry.space !== space || !storage.isUnderTemplates(entry.relPath) || entry.kind !== 'doc') throw badRequest('the template must be a document page from the templates of this space');
    template = entry.id;
  }
  await query('UPDATE spaces SET journal_folder = $2, journal_template = $3 WHERE slug = $1', [space, folder, template]);
  return { previous, current: { folder, ...(template ? { template } : {}) } };
}

/** Restores the columns from a trash snapshot (see trash/service.ts). */
export async function restoreJournal(space: string, snapshot: { folder: string | null; template: string | null } | undefined, run: Query = query): Promise<void> {
  if (!snapshot?.folder) return;
  let folder: string;
  try {
    folder = normalizeJournalFolder(snapshot.folder);
  } catch {
    return;
  }
  await run('UPDATE spaces SET journal_folder = $2, journal_template = $3 WHERE slug = $1', [space, folder, snapshot.template || null]);
}

/** The journal is on, or 400. */
export async function requireJournal(space: string): Promise<JournalSettings> {
  const settings = await getJournal(space);
  if (!settings) throw badRequest('the journal is off in this space');
  return settings;
}

export function requireJournalDate(date: string): string {
  if (!isJournalDate(date)) throw badRequest('date must be a real calendar date, YYYY-MM-DD');
  return date;
}

const DAY_PATH_RE = /^(.*)\/(\d{4}-\d{2}-\d{2})\.mdx?$/;

function dayOf(entry: { id: string; relPath: string; title: string }, folder: string): JournalDay | null {
  const m = DAY_PATH_RE.exec(entry.relPath);
  if (!m || m[1] !== folder || !isJournalDate(m[2])) return null;
  return { date: m[2], id: entry.id, path: entry.relPath, title: entry.title };
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Existing day pages of `[from, to]` that `readable` allows, oldest first. */
export async function listDays(space: string, from: string, to: string, readable: Set<string>): Promise<{ folder: string; days: JournalDay[] }> {
  const { folder } = await requireJournal(space);
  requireJournalDate(from);
  requireJournalDate(to);
  const span = daysBetween(from, to);
  if (span < 0) throw badRequest('from must not be after to');
  if (span > MAX_JOURNAL_RANGE_DAYS) throw badRequest(`the range is at most ${MAX_JOURNAL_RANGE_DAYS} days`);
  const rows = await query<{ id: string; path: string; title: string }>(
    `SELECT id, path, title FROM pages_index WHERE space_slug = $1 AND kind = 'doc' AND path COLLATE "C" >= $2 AND path COLLATE "C" <= $3 ORDER BY path COLLATE "C"`,
    [space, `${folder}/${from}`, `${folder}/${to}.mdx`],
  );
  const days: JournalDay[] = [];
  for (const r of rows) {
    const day = dayOf({ id: r.id, relPath: r.path, title: r.title }, folder);
    if (day && day.date >= from && day.date <= to && readable.has(day.id)) days.push(day);
  }
  return { folder, days };
}

/** The day page of `date` if it exists (any reader may know it exists only if `readable` holds it). */
export async function findDay(space: string, folder: string, date: string): Promise<JournalDay | null> {
  const row = await queryOne<{ id: string; path: string; title: string }>(
    `SELECT id, path, title FROM pages_index WHERE space_slug = $1 AND kind = 'doc' AND path = ANY($2::text[]) LIMIT 1`,
    [space, [`${folder}/${date}.md`, `${folder}/${date}.mdx`]],
  );
  return row ? dayOf({ id: row.id, relPath: row.path, title: row.title }, folder) : null;
}

/** The H1 of `body` replaced by `# date` (a body that does not open with an H1 gets one), so the page is titled with the date whatever the template calls itself. */
export function withDateTitle(body: string, date: string): string {
  const lines = body.replace(/^\uFEFF/, '').split('\n');
  const first = lines.findIndex((l) => l.trim() !== '');
  if (first >= 0 && /^#\s+\S/.test(lines[first])) {
    lines[first] = `# ${date}`;
    return lines.join('\n');
  }
  return `# ${date}\n\n${lines.slice(Math.max(first, 0)).join('\n')}`;
}

/**
 * What a new day page says: the template DOCUMENT (placeholders filled; its own subpages are never copied, so the day
 * stays one file) or the built-in `# date` + blank line. A template the caller cannot read gives the built-in content.
 */
export async function newDayMarkdown(user: User, space: string, settings: JournalSettings, date: string): Promise<string> {
  const builtIn = `# ${date}\n\n`;
  if (!settings.template) return builtIn;
  const template = await storage.getEntry(settings.template);
  if (!template || template.space !== space || template.kind !== 'doc' || !storage.isUnderTemplates(template.relPath)) return builtIn;
  if (!(await session.effectivePageRole(user, template))) return builtIn;
  const raw = (await liveCopyContent(template)) ?? (await storage.readFreshDocBody(template.id));
  return withDateTitle(substituteTemplate(raw, { date, author: user.name, title: date }), date);
}

/** A review target named by a (parent folder, title) pair: undefined when it is not a day of the space's journal, null when the day has no page yet (it must then be created under its exact name). */
export async function journalDayAt(space: string, parentPath: string, title: string): Promise<JournalDay | null | undefined> {
  const settings = await getJournal(space);
  if (!settings || storage.normalizeDirParam(parentPath) !== settings.folder || !isJournalDate(title)) return undefined;
  return findDay(space, settings.folder, title);
}

/** The trash holds a page at this exact path: creating a new day would leave the restored one under another name. */
async function dayInTrash(space: string, folder: string, date: string): Promise<boolean> {
  const rows = await query('SELECT 1 FROM trash_items WHERE space_slug = $1 AND kind = $2 AND orig_path = ANY($3::text[]) LIMIT 1', [space, 'doc', [`${folder}/${date}.md`, `${folder}/${date}.mdx`]]);
  return rows.length > 0;
}

const inFlight = new Map<string, Promise<unknown>>();

/** Runs `fn` after every earlier call with the same key has finished. */
async function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = inFlight.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  inFlight.set(key, run);
  try {
    return await run;
  } finally {
    if (inFlight.get(key) === run) inFlight.delete(key);
  }
}

/**
 * Gets the day page, or creates it as `user` (the caller has checked editor access and write scope). The page's
 * title is the ISO date and its file exactly `<folder>/<date>.md`. A day page that exists but is hidden from `user`
 * by page access is a 404 (the same answer as a page that is not there), never a second page. A day whose page is
 * in the trash is a 409: restoring it later would otherwise land under another name and drop out of the journal.
 * The file name is taken exactly: when another process wins the race the create fails with 409 and the day is read
 * again, so there is never a `-2` page.
 */
export async function ensureDay(user: User, space: string, date: string, opts: { create: boolean }): Promise<{ day: JournalDay | null; created: boolean }> {
  requireJournalDate(date);
  return serialized(`${space}:${date}`, async () => {
    const settings = await requireJournal(space);
    const readExisting = async (): Promise<{ day: JournalDay; created: false } | null> => {
      const existing = await findDay(space, settings.folder, date);
      if (!existing) return null;
      const entry = await storage.requireEntry(existing.id);
      if (!(await session.effectivePageRole(user, entry))) throw notFound('page');
      return { day: existing, created: false };
    };
    const found = await readExisting();
    if (found) return found;
    if (!opts.create) return { day: null, created: false };
    await session.requireAgentWriteAllowed(user, space, settings.folder);
    await requireIndexedFolder(space, settings.folder);
    if (await dayInTrash(space, settings.folder, date)) throw conflict('the journal page of this day is in the trash: restore it from the trash');
    gitSync.recordEditor(space, { name: user.name, email: user.email });

    let meta: { id: string };
    try {
      meta = await storage.createPage(
        { space, parentPath: settings.folder, title: date, kind: 'doc', fileStem: date },
        { docBody: await newDayMarkdown(user, space, settings, date), exactName: true },
      );
    } catch (err) {
      // Lost a race (another process made the file first): that page is the day.
      if (err instanceof HttpError && err.status === 409) {
        const winner = await readExisting();
        if (winner) return winner;
        throw err;
      }
      // Anything else after the file was written (not indexed): take the orphan away instead of leaving it behind.
      if (!(err instanceof HttpError)) {
        for (const ext of ['.md', '.mdx']) await removeRepoPath(nodePath.join(storage.getSpaceDir(space), settings.folder, `${date}${ext}`)).catch(() => undefined);
      }
      throw err;
    }
    const entry = await storage.requireEntry(meta.id);
    await recordPageChange(user.id, 'page.create', entry.id, space, undefined, snapshotPageChange(entry));
    gitSync.noteActivity(space);
    return { day: { date, id: entry.id, path: entry.relPath, title: entry.title }, created: true };
  });
}
