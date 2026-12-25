/**
 * The scenarios of docs/spec-file-owners.md §9 that no other file tests directly (numbers as in the table). "-" there
 * means closed to mallory, who is shut out of the restricted page.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import { WebSocket as WS } from 'ws';
import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import * as collab from './collab.js';
import { resolveCopyScope } from './copyScope.js';
import { query } from './db/pool.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import { adoptFiles, adoptSpaces } from './fileAdoption.js';
import { fileKit } from './fileTestKit.js';
import * as git from './git.js';
import { restrictedPlanFor } from './gitRestricted.js';
import * as gitSync from './gitSync.js';
import * as storage from './storage.js';

const run = promisify(execFile);
git.__allowLocalRepoPathsForTests();
const ME = { name: 'T', email: 't@example.test' };

describe('file owners: the remaining scenarios', { timeout: 120_000 }, () => {
  let teardown: () => Promise<void>;
  let k: Awaited<ReturnType<typeof fileKit>>;
  let app: FastifyInstance;
  let server: http.Server;
  const extra: string[] = [];
  const temps: string[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    k = await fileKit();
    app = Fastify();
    await app.ready();
    collab.initCollab();
    server = http.createServer();
    collab.attachToServer(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await app?.close();
    await gitSync.flushAllPendingSyncs();
    await k.cleanup();
    for (const space of extra) await deleteTestSpace(space).catch(() => {});
    for (const dir of temps) await fs.rm(dir, { recursive: true, force: true });
    await teardown();
  });

  /** A restricted page of the owner holding an older repository file it names. */
  async function legacySecret(space: string, rel = 'h/salary.png') {
    await k.legacy(space, rel, `SECRET ${rel}`);
    const h = await k.page(space, 'Payroll', k.link(space, rel));
    await k.restrict(h);
    return h;
  }
  const trashOf = (pageId: string) => storage.deletePage(pageId, k.owner.id, async () => {});

  async function typeLive(pageId: string, addition: string, beforeSave: () => Promise<void>): Promise<void> {
    const { token } = await authStore.createSession(k.owner.id);
    const headers = { Cookie: `${session.SESSION_COOKIE_NAME}=${token}` };
    const Socket = class extends WS {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { headers });
      }
    } as unknown as typeof globalThis.WebSocket;
    const ydoc = new Y.Doc();
    const port = (server.address() as { port: number }).port;
    const provider = new WebsocketProvider(`ws://127.0.0.1:${port}/collab`, pageId, ydoc, { WebSocketPolyfill: Socket, disableBc: true });
    const until = async (check: () => boolean) => {
      for (let i = 0; !check(); i++) {
        if (i > 400) throw new Error('timed out');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    try {
      await until(() => provider.synced);
      const text = ydoc.getText('content');
      text.insert(text.length, addition);
      await until(() => !!collab.getLiveText(pageId)?.includes(addition.trim()));
      await beforeSave();
    } finally {
      provider.destroy();
      await collab.roomSettled(pageId);
    }
  }

  it('4, 6: a name written ahead of the upload gets nothing; the writer’s own upload is their page’s', async () => {
    const space = await k.newSpace();
    const h = await k.page(space, 'Payroll', `![[plan.png]] ${k.link(space, 'assets/plan.png')}`);
    await k.restrict(h);
    await k.legacy(space, 'decoy/plan.png', 'DECOY');
    await k.page(space, 'Hoard', `${k.link(space, 'assets/plan.png')} ![[plan.png]]`);
    const file = await k.upload(k.owner, space, h.id, 'plan.png', 'SECRET-PLAN');
    expect(file).not.toBe('assets/plan.png');
    expect(await k.reads(k.mallory, space, file)).toBe(false);
    expect(await k.reads(k.owner, space, file)).toBe(true);
  });

  it('9, 11: a file arriving where a restricted page already names it is closed; with an open page showing it too it stays everybody’s', async () => {
    const space = await k.newSpace();
    const h = await k.page(space, 'Payroll', `${k.link(space, 'img/later.png')} ${k.link(space, 'img/both.png')}`);
    await k.restrict(h);
    await k.page(space, 'Decoy', k.link(space, 'img/both.png'));
    await k.legacy(space, 'img/later.png', 'LATER');
    await k.legacy(space, 'img/both.png', 'BOTH');
    expect(await k.reads(k.mallory, space, 'img/later.png')).toBe(false);
    expect(await k.reads(k.mallory, space, 'img/both.png')).toBe(true);
  });

  it('13: naming a trashed page’s file from another page, live or trashed, restricted or not, opens nothing', async () => {
    const space = await k.newSpace();
    const h = await legacySecret(space);
    await trashOf(h.id);
    const own = await k.page(space, 'Own', k.link(space, 'h/salary.png'));
    expect(await k.reads(k.mallory, space, 'h/salary.png')).toBe(false);
    await k.restrict(own, k.mallory);
    expect(await k.reads(k.mallory, space, 'h/salary.png')).toBe(false);
    await storage.deletePage(own.id, k.mallory.id, async () => {});
    expect(await k.reads(k.mallory, space, 'h/salary.png')).toBe(false);
    expect(await k.reads(k.friend, space, 'h/salary.png')).toBe(false);
  });

  it('14: typed into a restricted page that is deleted before the text is saved: closed', async () => {
    const space = await k.newSpace();
    await k.legacy(space, 'h/s.png', 'S');
    const h = await k.page(space, 'Payroll', 'text');
    await k.restrict(h);
    await typeLive(h.id, `\n${k.link(space, 'h/s.png')}\n`, async () => {
      await trashOf(h.id);
    });
    expect(await k.reads(k.mallory, space, 'h/s.png')).toBe(false);
  });

  it('15: restricted text not saved yet already closes the file for another who names it', async () => {
    const space = await k.newSpace();
    await k.legacy(space, 'h/s.png', 'S');
    const h = await k.page(space, 'Payroll', 'text');
    await k.restrict(h);
    await typeLive(h.id, `\n${k.link(space, 'h/s.png')}\n`, async () => {
      expect(await k.reads(k.mallory, space, 'h/s.png')).toBe(false);
    });
  });

  it('16, 17, 19: copies, templates, moves and edits of a page that names the secret grant nothing', async () => {
    const space = await k.newSpace();
    await legacySecret(space);
    const q = await k.page(space, 'Q', k.link(space, 'h/salary.png'));
    const scope = async () => resolveCopyScope(k.owner, await storage.requireEntry(q.id), true, true);
    await storage.duplicatePage(q.id, undefined, 'Q copy', await scope());
    await storage.copyPage(q.id, space, '', undefined, true, await scope());
    const template = await storage.createPage({ space, parentPath: '_templates', title: 'salary', kind: 'doc' });
    await storage.writeDocBody(template.id, `# salary\n\n![x](/files/${space}/h/{{title}}.png)\n`);
    await storage.createFromTemplate(template.id, space, '', { author: 'o', title: 'salary', scope: await resolveCopyScope(k.owner, await storage.requireEntry(template.id), true, true) });
    await storage.createPage({ space, parentPath: '', title: 'Box', kind: 'doc' });
    await storage.movePage(q.id, 'box');
    await storage.renamePageSlug(q.id, 'renamed');
    const moved = await storage.requireEntry(q.id);
    await k.write(moved, 'gone');
    await k.write(moved, k.link(space, 'h/salary.png'));
    expect(await k.reads(k.mallory, space, 'h/salary.png')).toBe(false);
    expect(await query('SELECT 1 FROM page_file_grants g JOIN page_files f ON f.id = g.file_id WHERE f.space_slug = $1', [space])).toEqual([]);
  });

  it('20: a copy or move that turns a relative link onto the secret grants nothing', async () => {
    const space = await k.newSpace();
    await k.legacy(space, 'a/pay.png', 'harmless');
    await k.page(space, 'a');
    await k.page(space, 'vault');
    await legacySecret(space, 'vault/pay.png');
    const mine = await k.page(space, 'Howto', '![p](pay.png)', 'a');
    await storage.copyPage(mine.id, space, 'vault', undefined, true, await resolveCopyScope(k.owner, mine, true, true));
    const second = await k.page(space, 'Second', '![p](pay.png)', 'a');
    await storage.movePage(second.id, 'vault');
    expect(await k.reads(k.mallory, space, 'vault/pay.png')).toBe(false);
  });

  it('22, 28: a recorded name is not taken again, and another case of it meets the same verdict', async () => {
    const space = await k.newSpace();
    const h = await k.page(space, 'Payroll');
    await k.restrict(h);
    const file = await k.upload(k.owner, space, h.id, 'image.png', 'SECRET');
    await fs.rm(path.join(storage.getSpaceDir(space), file));
    await storage.scanSpace(space);
    const p = await k.page(space, 'Mine');
    expect(await k.upload(k.mallory, space, p.id, 'image.png', 'other')).not.toBe(file);
    await fs.writeFile(path.join(storage.getSpaceDir(space), file), 'SECRET');
    await storage.scanSpace(space);
    expect(await k.reads(k.mallory, space, file)).toBe(false);
    expect(await k.reads(k.mallory, space, file.toUpperCase())).toBe(false);
  });

  it('31, 32: two readers at once get their own answers, and indexing everything again changes nothing', async () => {
    const space = await k.newSpace();
    await legacySecret(space);
    const [a, b] = await Promise.all([k.reads(k.owner, space, 'h/salary.png'), k.reads(k.mallory, space, 'h/salary.png')]);
    expect([a, b]).toEqual([true, false]);
    const before = await k.records(space);
    await query('DELETE FROM page_links l USING pages_index p WHERE l.source_page_id = p.id AND p.space_slug = $1', [space]);
    await query('DELETE FROM space_files WHERE space_slug = $1', [space]);
    await storage.scanSpace(space);
    expect(await k.records(space)).toEqual(before);
  });

  it('35: after the old version ran, restricted naming adopts and its trashed pages keep their files', async () => {
    const space = await k.newSpace();
    const h = await legacySecret(space);
    await trashOf(h.id);
    // What the old version leaves: no record, no mark of the upgrade.
    await query('DELETE FROM page_files WHERE space_slug = $1', [space]);
    await query('DELETE FROM page_files_adopted WHERE space_slug = $1', [space]);
    await k.legacy(space, 'img/new.png', 'NEW');
    const late = await k.page(space, 'Late');
    await k.restrict(late);
    await k.write(late, k.link(space, 'img/new.png'));
    expect((await adoptSpaces()).failed).toEqual([]);
    expect(await k.reads(k.mallory, space, 'h/salary.png')).toBe(false);
    expect(await k.reads(k.mallory, space, 'img/new.png')).toBe(false);
  });

  it('47, 48: published arrivals are not adopted; a third copy of the bytes is read but kept out of git', async () => {
    const space = await k.newSpace();
    const h = await k.page(space, 'Payroll', k.link(space, 'img/pushed.png'));
    await k.restrict(h);
    await fs.mkdir(path.join(storage.getSpaceDir(space), 'img'), { recursive: true });
    await fs.writeFile(path.join(storage.getSpaceDir(space), 'img/pushed.png'), 'PUSHED');
    await k.publish(space);
    await storage.scanSpace(space);
    expect(await k.records(space)).toEqual([]);
    // Today's rule holds it while the page names it, and lets it go with the link.
    expect(await k.reads(k.mallory, space, 'img/pushed.png')).toBe(false);
    await k.write(h, 'nothing');
    expect(await k.reads(k.mallory, space, 'img/pushed.png')).toBe(true);
    const file = await k.upload(k.owner, space, h.id, 'u.png', 'SAME-BYTES');
    await k.legacy(space, 'img/third.png', 'SAME-BYTES');
    expect(await k.reads(k.mallory, space, file)).toBe(false);
    expect(await k.reads(k.mallory, space, 'img/third.png')).toBe(true);
    expect((await restrictedPlanFor(space)).set.files).toContain('img/third.png');
  });

  it('49: while a sync’s files are set aside nothing is concluded from the tree', async () => {
    const space = await k.newSpace();
    await legacySecret(space);
    const before = await k.records(space);
    await k.legacy(space, 'img/s.png', 'S');
    const late = await k.page(space, 'Late');
    await k.restrict(late);
    await query('DELETE FROM page_files WHERE space_slug = $1 AND path = $2', [space, 'img/s.png']);
    const held = path.join(storage.getRepoDir(space), '.git', 'folio-held');
    await fs.mkdir(held, { recursive: true });
    await fs.writeFile(path.join(held, 'kept.md'), 'x');
    await k.write(late, k.link(space, 'img/s.png'));
    expect(await adoptFiles(space)).toBe(0);
    expect(await k.records(space)).toEqual(before);
    expect(await k.reads(k.mallory, space, 'h/salary.png')).toBe(false);
    await fs.rm(held, { recursive: true, force: true });
  });

  it('50: taking git’s bytes over a recorded file keeps its owner and drops what grants said', async () => {
    const tag = `${Date.now()}`;
    const bare = path.join(os.tmpdir(), `folio-sc-bare-${tag}.git`);
    const seed = path.join(os.tmpdir(), `folio-sc-seed-${tag}`);
    const other = path.join(os.tmpdir(), `folio-sc-other-${tag}`);
    temps.push(bare, seed, other);
    await run('git', ['init', '--bare', '-b', 'main', bare]);
    await fs.mkdir(seed, { recursive: true });
    await git.initWithCommit(seed, 'seed');
    await fs.writeFile(path.join(seed, 'home.md'), '# Home\n');
    await git.commitAll(seed, 'seed', ME);
    await run('git', ['remote', 'add', 'origin', bare], { cwd: seed });
    await git.push(seed, 'main');
    const space = (await storage.createSpaceFromRepo({ name: `Take ${tag}`, repoUrl: bare, branch: 'main', rootPath: '', createdBy: null })).slug;
    extra.push(space);
    await authStore.setMembership(space, k.owner.id, 'admin');
    await authStore.setMembership(space, k.mallory.id, 'editor');
    const h = await k.page(space, 'Payroll');
    await k.restrict(h);
    const file = await k.upload(k.owner, space, h.id, 'p.bin', 'A\u0000first');
    const q = await k.page(space, 'Q');
    const { grant } = await import('./fileOwners.js');
    await grant((await authStore.findUserById(k.owner.id))!, space, q.id, file, true);
    const synced = await gitSync.performSync(space);
    expect(synced.status, synced.lastError ?? '').toBe('clean');
    await git.clone(bare, other, 'main');
    await fs.writeFile(path.join(other, file), 'A\u0000theirs');
    await run('git', ['-C', other, '-c', 'user.name=o', '-c', 'user.email=o@x', 'commit', '-qam', 'theirs']);
    await git.push(other, 'main');
    await fs.writeFile(path.join(storage.getRepoDir(space), file), 'A\u0000mine!!');
    expect((await gitSync.performSync(space)).status).toBe('conflict');
    const repoPath = file;
    await expect(gitSync.resolveConflict(space, repoPath, 'take-git', ME, (await authStore.findUserById(k.mallory.id))!)).rejects.toThrow();
    await gitSync.resolveConflict(space, repoPath, 'take-git', ME, (await authStore.findUserById(k.owner.id))!);
    expect((await k.records(space)).map((r) => r.owner_page_id)).toEqual([h.id]);
    expect(await k.reads(k.mallory, space, file)).toBe(false);
    expect(await k.reads(k.owner, space, file)).toBe(true);
  });

  it('53: control characters never get into an uploaded name', async () => {
    const space = await k.newSpace();
    const h = await k.page(space, 'Payroll');
    const file = await k.upload(k.owner, space, h.id, 'a\r\nb\u0001c\t.p\nng', 'X');
    // eslint-disable-next-line no-control-regex
    expect(file).not.toMatch(/[\u0000-\u001f]/);
    expect(await k.reads(k.owner, space, file)).toBe(true);
    await k.restrict(h);
    expect((await restrictedPlanFor(space)).set.files).toContain(file);
  });

  it('a template, a data table and a PDF page own files like any page', async () => {
    const space = await k.newSpace();
    const template = await storage.createPage({ space, parentPath: '_templates', title: 'T', kind: 'doc' });
    const table = await storage.createPage({ space, parentPath: '', title: 'Rows', kind: 'table' });
    const pdf = await storage.uploadFilePage(space, '', 'manual.pdf', '.pdf', Buffer.from('%PDF-1.4 x'));
    for (const id of [template.id, table.id, pdf.id]) {
      const file = await k.upload(k.owner, space, id, 'f.png', `F ${id}`);
      expect(await k.reads(k.mallory, space, file)).toBe(true);
      await k.restrict(await storage.requireEntry(id));
      expect(await k.reads(k.mallory, space, file)).toBe(false);
      expect(await k.reads(k.owner, space, file)).toBe(true);
    }
  });
});
