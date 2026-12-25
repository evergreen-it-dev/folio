/**
 * POST /api/pages/:id/duplicate (the owner, 01.10.2026: "add duplicate, so it
 * duplicates the whole tree if there is one").
 *
 * The copying itself is storage.duplicatePage, covered in storage.test.ts.
 * What is asserted here is the route around it: who may duplicate, that the
 * request needs no destination, and that the title sent by the client lands
 * on the copy's root and nowhere else.
 *
 * Same harness as offlineCreate.test.ts: real PG (isolated schema), real
 * files, the real routes through Fastify's inject.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import * as fastifyMultipartModule from '@fastify/multipart';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerRoutes } from './routes.js';
import * as storage from './storage.js';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorateRequest('authUser', null);
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
  });
  await app.register(fastifyMultipartModule.default, { limits: { fileSize: 50 * 1024 * 1024 } });
  await app.register(fastifyCookieModule.default);
  await app.register(async (protectedScope) => {
    protectedScope.addHook('onRequest', session.requireSession);
    registerRoutes(protectedScope);
  });
  await app.ready();
  return app;
}

describe('POST /api/pages/:id/duplicate (real PG + real files, fastify inject)', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let editorCookie: string;
  let viewerCookie: string;
  let space: string;

  function duplicate(id: string, body: Record<string, unknown> | undefined, cookie = editorCookie) {
    return app.inject({ method: 'POST', url: `/api/pages/${id}/duplicate`, payload: body, headers: { cookie } });
  }

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const editor = await authStore.createUser({ email: `dup-editor-${Date.now()}@test.local`, name: 'Editor', passwordHash: 'x', isAdmin: false });
    const viewer = await authStore.createUser({ email: `dup-viewer-${Date.now()}@test.local`, name: 'Viewer', passwordHash: 'x', isAdmin: false });
    editorCookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(editor.id)).token}`;
    viewerCookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(viewer.id)).token}`;

    space = (await storage.createSpace(`Duplicate Route ${Date.now()}`, editor.id)).slug;
    await authStore.setMembership(space, editor.id, 'editor');
    await authStore.setMembership(space, viewer.id, 'viewer');

    app = await buildApp();
  });

  afterAll(async () => {
    await app?.close();
    await deleteTestSpace(space);
    await teardownSchema();
  });

  it('copies the page and its children next to the original, the sent title on the copy alone', async () => {
    const parent = await storage.createPage({ space, parentPath: 'loops', title: 'Fastline', kind: 'doc' });
    const child = await storage.createPage({ space, parentPath: 'loops/fastline', title: 'Notes', kind: 'doc' });

    const res = await duplicate(parent.id, { title: 'Fastline (copy)' });
    expect(res.statusCode).toBe(201);
    const copy = res.json() as { id: string; space: string; path: string; title: string };

    expect(copy.id).not.toBe(parent.id);
    expect(copy).toMatchObject({ space, title: 'Fastline (copy)' });
    expect(copy.path.startsWith('loops/')).toBe(true);
    expect(copy.path).not.toBe(parent.path);

    const copiedChildren = await storage.getSubtree(await storage.requireEntry(copy.id), 2);
    expect(copiedChildren.map((n) => n.title)).toEqual(['Notes']);
    expect(copiedChildren[0].id).not.toBe(child.id);

    // The original and its child are untouched.
    expect((await storage.requireEntry(parent.id)).title).toBe('Fastline');
    expect((await storage.getSubtree(await storage.requireEntry(parent.id), 2)).map((n) => n.id)).toEqual([child.id]);
  });

  it('indexes a front matter title with a line break on one line, and duplicates it as the sidebar asks', async () => {
    // No H1: the title comes from the front matter (a vault page written outside Folio).
    await fs.writeFile(path.join(storage.getSpaceDir(space), 'vault-note.md'), '---\ntitle: "a\\nb"\n---\nText.\n', 'utf8');
    await storage.scanSpace(space);
    const id = (await storage.getEntryIdByExactPath(space, 'vault-note.md'))!;
    const entry = await storage.requireEntry(id);
    expect(entry.title).toBe('a b');

    // The sidebar sends `${title} (copy)` (web/src/app/sidebar/TreeRow.tsx).
    const res = await duplicate(id, { title: `${entry.title} (copy)` });
    expect([res.statusCode, (res.json() as { title: string }).title]).toEqual([201, 'a b (copy)']);
  });

  it('indexes a board, form or artifact title stored on several lines on one line, and duplicates each as the sidebar asks', async () => {
    const dir = storage.getSpaceDir(space);
    // Board: the title lives in the base64 `folio-title` header, rewritten here by hand.
    const board = await storage.createPage({ space, parentPath: '', title: 'Plan', kind: 'board' });
    const boardAbs = path.join(dir, board.path);
    await fs.writeFile(boardAbs, storage.withBoardHeader(await fs.readFile(boardAbs, 'utf8'), board.id, undefined, 'b1\n\nb2', undefined), 'utf8');
    // Form: `title` in its front matter.
    const form = await storage.createPage({ space, parentPath: '', title: 'Survey', kind: 'form' });
    const formAbs = path.join(dir, form.path);
    await fs.writeFile(formAbs, (await fs.readFile(formAbs, 'utf8')).replace(/^title: .*$/m, 'title: "f1\\r\\nf2"'), 'utf8');
    // Artifact: `title` in artifact.yaml.
    await fs.mkdir(path.join(dir, 'report.artifact'), { recursive: true });
    await fs.writeFile(path.join(dir, 'report.artifact/index.html'), '<!doctype html><title>r</title><p>r</p>\n', 'utf8');
    await fs.writeFile(path.join(dir, 'report.artifact/artifact.yaml'), 'title: "c1\\nc2"\n', 'utf8');
    await storage.scanSpace(space);

    const artifactId = (await storage.getEntryIdByExactPath(space, 'report.artifact'))!;
    // An artifact copy keeps the original's title whatever is sent (storage.retitleCopy has no artifact branch).
    for (const [id, title, copyTitle] of [
      [board.id, 'b1 b2', 'b1 b2 (copy)'],
      [form.id, 'f1 f2', 'f1 f2 (copy)'],
      [artifactId, 'c1 c2', 'c1 c2'],
    ]) {
      expect((await storage.requireEntry(id)).title).toBe(title);
      const res = await duplicate(id, { title: `${title} (copy)` });
      expect([res.statusCode, (res.json() as { title: string }).title]).toEqual([201, copyTitle]);
    }
    // A duplicate title with a line break is flattened, not refused; a form's copy is indexed on one line too (writeFormDoc).
    const res = await duplicate(form.id, { title: 'Dup\r\n\r\n## Injected' });
    expect([res.statusCode, (res.json() as { title: string }).title]).toEqual([201, 'Dup ## Injected']);
    expect((await storage.requireEntry((res.json() as { id: string }).id)).title).toBe('Dup ## Injected');
  });

  it('works with no body at all — the copy then keeps the title', async () => {
    const page = await storage.createPage({ space, parentPath: '', title: 'Plain', kind: 'doc' });
    const res = await duplicate(page.id, undefined);
    expect(res.statusCode).toBe(201);
    expect((res.json() as { title: string }).title).toBe('Plain');
  });

  it('refuses a viewer: reading the page is not enough to write next to it', async () => {
    const page = await storage.createPage({ space, parentPath: '', title: 'Guarded', kind: 'doc' });
    const before = (await storage.listEntries(space)).length;
    const res = await duplicate(page.id, { title: 'Guarded (copy)' }, viewerCookie);
    expect(res.statusCode).toBe(403);
    expect((await storage.listEntries(space)).length).toBe(before);
  });

  it('refuses a blank title rather than writing a nameless page', async () => {
    const page = await storage.createPage({ space, parentPath: '', title: 'Named', kind: 'doc' });
    const res = await duplicate(page.id, { title: '   ' });
    expect(res.statusCode).toBe(400);
  });

  it('refuses a non-admin duplicating a page whose git folder normalizes into .agent', async () => {
    const dir = storage.getSpaceDir(space);
    await fs.mkdir(path.join(dir, '.agent', 'rules'), { recursive: true });
    await fs.mkdir(path.join(dir, ' .agent', 'linked'), { recursive: true });
    await fs.symlink(path.join(dir, '.agent', 'rules'), path.join(dir, '.agent', 'linked'));
    await fs.writeFile(path.join(dir, ' .agent', 'linked', 'note.md'), '# Note\n', 'utf8');
    try {
      await storage.scanSpace(space);
      const id = (await storage.getEntryIdByExactPath(space, ' .agent/linked/note.md'))!;
      expect(id).toBeTruthy();

      const res = await duplicate(id, { title: 'Note (copy)' }, editorCookie);
      expect(res.statusCode).toBe(403);
      expect(await fs.readdir(path.join(dir, '.agent', 'rules'))).toEqual([]);
    } finally {
      await fs.rm(path.join(dir, ' .agent'), { recursive: true, force: true });
      await fs.rm(path.join(dir, '.agent'), { recursive: true, force: true });
      await storage.scanSpace(space);
    }
  });

  it('refuses a non-admin converting a canvas into a folder that normalizes to .agent, while allowing a space admin', async () => {
    const dir = storage.getSpaceDir(space);
    const admin = await authStore.createUser({ email: `dup-admin-${Date.now()}@example.com`, name: 'Space Admin', passwordHash: 'x', isAdmin: false });
    const adminCookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(admin.id)).token}`;
    await authStore.setMembership(space, admin.id, 'admin');

    const canvasJson = JSON.stringify({ nodes: [], edges: [] });
    await fs.writeFile(path.join(dir, 'Map.canvas'), canvasJson, 'utf8');
    await fs.mkdir(path.join(dir, ' .agent'), { recursive: true });
    await fs.writeFile(path.join(dir, ' .agent', 'Inside.canvas'), canvasJson, 'utf8');
    try {
      await storage.scanSpace(space);
      const mapId = (await storage.getEntryIdByExactPath(space, 'Map.canvas'))!;
      const insideId = (await storage.getEntryIdByExactPath(space, ' .agent/Inside.canvas'))!;
      expect(mapId).toBeTruthy();
      expect(insideId).toBeTruthy();

      const explicitRes = await app.inject({
        method: 'POST',
        url: `/api/pages/${mapId}/canvas/convert`,
        payload: { parentPath: ' .agent' },
        headers: { cookie: editorCookie },
      });
      expect(explicitRes.statusCode).toBe(403);

      const inheritedRes = await app.inject({
        method: 'POST',
        url: `/api/pages/${insideId}/canvas/convert`,
        payload: {},
        headers: { cookie: editorCookie },
      });
      expect(inheritedRes.statusCode).toBe(403);

      const adminRes = await app.inject({
        method: 'POST',
        url: `/api/pages/${mapId}/canvas/convert`,
        payload: { parentPath: ' .agent' },
        headers: { cookie: adminCookie },
      });
      expect(adminRes.statusCode).toBe(201);
      expect((adminRes.json() as { board: { path: string } }).board.path.startsWith('.agent/')).toBe(true);
    } finally {
      await fs.rm(path.join(dir, 'Map.canvas'), { force: true });
      await fs.rm(path.join(dir, ' .agent'), { recursive: true, force: true });
      await fs.rm(path.join(dir, '.agent'), { recursive: true, force: true });
      await storage.scanSpace(space);
    }
  });

  it('refuses a non-admin uploading a file page into .agent (raw or whitespace-padded), while allowing a space admin', async () => {
    const dir = storage.getSpaceDir(space);
    const admin = await authStore.createUser({ email: `file-admin-${Date.now()}@example.com`, name: 'Space Admin', passwordHash: 'x', isAdmin: false });
    const adminCookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(admin.id)).token}`;
    await authStore.setMembership(space, admin.id, 'admin');

    function multipartPdf(parentPath: string, filename: string): { payload: Buffer; headers: Record<string, string> } {
      const boundary = '----folioAgentFileTestBoundary99';
      const pdf = Buffer.from('%PDF-1.4\n% minimal\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1');
      const head = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="parentPath"\r\n\r\n${parentPath}\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`,
      );
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
      return { payload: Buffer.concat([head, pdf, tail]), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
    }

    try {
      for (const parentPath of ['.agent', ' .agent']) {
        const mp = multipartPdf(parentPath, 'note.pdf');
        const res = await app.inject({
          method: 'POST',
          url: `/api/spaces/${encodeURIComponent(space)}/file`,
          payload: mp.payload,
          headers: { ...mp.headers, cookie: editorCookie },
        });
        expect(res.statusCode).toBe(403);
      }

      const adminMp = multipartPdf('.agent', 'guide.pdf');
      const adminRes = await app.inject({
        method: 'POST',
        url: `/api/spaces/${encodeURIComponent(space)}/file`,
        payload: adminMp.payload,
        headers: { ...adminMp.headers, cookie: adminCookie },
      });
      expect(adminRes.statusCode).toBe(201);
      expect((adminRes.json() as { path: string }).path).toBe('.agent/guide.pdf');
    } finally {
      await fs.rm(path.join(dir, '.agent'), { recursive: true, force: true });
      await storage.scanSpace(space);
    }
  });

  it('answers 404 for a page that does not exist', async () => {
    const res = await duplicate('01ARZ3NDEKTSV4RRFFQ69G5FAV', { title: 'x' });
    expect(res.statusCode).toBe(404);
  });
});
