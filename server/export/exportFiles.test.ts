/**
 * What an export may put into its document from the space's files: exactly what `/files` would hand the same reader.
 * The print, PDF and DOCX paths read the files themselves, so they apply that rule themselves (readFileForExport).
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fastifyCookieModule from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';
import JSZip from 'jszip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from '../auth/store.js';
import * as session from '../auth/session.js';
import { query } from '../db/pool.js';
import { deleteTestSpace, setUpTestSchema } from '../db/testSchema.js';
import { HttpError } from '../errors.js';
import * as storage from '../storage.js';
import { registerExportRoutes, registerPublicExportRoutes, registerPublicSiteExportRoutes } from './routes.js';

/** A valid 1x1 PNG with `marker` appended, so the bytes of each file are recognisable. */
const png = (marker: string) =>
  Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'), Buffer.from(marker)]);

describe('files inlined into an export', () => {
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  let space: string;
  let outside: string;
  let pageId: string;
  let ownerCookie: string;
  let readerCookie: string;
  const get = (url: string, cookie?: string) => app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    const stamp = Date.now();
    const person = async (name: string) => {
      const user = await authStore.createUser({ email: `${name}-${stamp}@example.com`, name, passwordHash: 'x', isAdmin: false });
      return { id: user.id, cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}` };
    };
    const owner = await person('owner');
    const reader = await person('reader');
    ownerCookie = owner.cookie;
    readerCookie = reader.cookie;
    space = (await storage.createSpace(`Export files ${stamp}`, owner.id)).slug;
    await authStore.setMembership(space, owner.id, 'admin');
    await authStore.setMembership(space, reader.id, 'viewer');

    const root = storage.getSpaceDir(space);
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-test-export-'));
    await fs.writeFile(path.join(outside, 'target.png'), png('outside-marker'));
    await fs.symlink(path.join(outside, 'target.png'), path.join(root, 'linked.png'));
    await fs.symlink(outside, path.join(root, 'linked-folder'));
    await fs.writeFile(path.join(root, 'open.png'), png('open-marker'));
    await fs.writeFile(path.join(root, 'private.png'), png('private-marker'));

    const board = await storage.createPage({ space, parentPath: '', title: 'Plan', kind: 'board' });
    await storage.writeBoardSvg(board.id, '<svg xmlns="http://www.w3.org/2000/svg"><metadata>x</metadata><text>board-marker</text></svg>');
    const secret = await storage.createPage({ space, parentPath: '', title: 'Secret', kind: 'doc' }, { docBody: '# Secret\n\n![](private.png)\n' });
    for (const id of [board.id, secret.id]) await query('INSERT INTO page_access (page_id, owner_id) VALUES ($1, $2)', [id, owner.id]);
    const page = await storage.createPage(
      { space, parentPath: '', title: 'Report', kind: 'doc' },
      { docBody: `# Report\n\n![](open.png)\n\n![](linked.png)\n\n![](linked-folder/target.png)\n\n![](/files/${space}/${board.path})\n` },
    );
    pageId = page.id;

    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _req, reply) => reply.status(err instanceof HttpError ? err.status : 500).send({ error: String(err) }));
    await app.register(fastifyCookieModule.default);
    await app.register(async (scope) => {
      scope.addHook('onRequest', session.requireSession);
      registerExportRoutes(scope);
    });
    registerPublicExportRoutes(app);
    registerPublicSiteExportRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await deleteTestSpace(space).catch(() => {});
    await fs.rm(outside, { recursive: true, force: true });
    await teardown();
  });

  const has = (html: string, marker: string) => html.includes(marker) || html.includes(png(marker).toString('base64'));

  it('print: a restricted board shows for its owner only, an open image for everyone, a symlinked file for nobody', async () => {
    const owner = await get(`/api/pages/${pageId}/print`, ownerCookie);
    const reader = await get(`/api/pages/${pageId}/print`, readerCookie);
    expect([owner.statusCode, reader.statusCode]).toEqual([200, 200]);
    expect(['open-marker', 'board-marker', 'outside-marker'].map((m) => has(owner.body, m))).toEqual([true, true, false]);
    expect(['open-marker', 'board-marker', 'outside-marker'].map((m) => has(reader.body, m))).toEqual([true, false, false]);
  });

  it('docx: the same files are left out', async () => {
    const media = async (cookie: string) => {
      const zip = await JSZip.loadAsync((await get(`/api/pages/${pageId}/export.docx`, cookie)).rawPayload);
      return Promise.all(zip.file(/^word\/media\//).map((file) => file.async('nodebuffer')));
    };
    const files = await media(readerCookie);
    expect(files.some((data) => data.equals(png('open-marker')))).toBe(true);
    expect(files.some((data) => data.equals(png('outside-marker')))).toBe(false);
    expect(files).toHaveLength(1);
  });

  it('a public site export follows the public rule: no restricted board', async () => {
    await authStore.setSpaceVisibility(space, 'public');
    await query('UPDATE spaces SET public_allow_download = true WHERE slug = $1', [space]);
    const res = await get(`/api/public/spaces/${space}/pages/${pageId}/export.docx`);
    expect(res.statusCode).toBe(200);
    const zip = await JSZip.loadAsync(res.rawPayload);
    expect(zip.file(/^word\/media\//)).toHaveLength(1);
    await authStore.setSpaceVisibility(space, 'private');
  });

  it('the print document is sandboxed for a browser, inline and by ticket', async () => {
    const inline = await get(`/api/pages/${pageId}/print`, readerCookie);
    const { url } = (await get(`/api/pages/${pageId}/print?ticket=1`, readerCookie)).json() as { url: string };
    const byTicket = await get(new URL(url).pathname);
    for (const res of [inline, byTicket]) {
      expect(res.statusCode).toBe(200);
      const csp = String(res.headers['content-security-policy']);
      expect(csp).toMatch(/(^|;)\s*sandbox\s*(;|$)/);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toMatch(/img-src data: https: http:\/\/[^ ;]+\/a\//);
      expect(csp).not.toMatch(/script-src|allow-scripts|allow-same-origin/);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    }
  });
});
