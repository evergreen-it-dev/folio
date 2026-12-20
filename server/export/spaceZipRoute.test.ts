/**
 * GET /api/admin/spaces/:space/export.zip (GHSA-hpw7): only a real admin member
 * of the space may export it (an instance admin who is not one is refused),
 * and the archive holds only what page access leaves open to that caller.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import JSZip from 'jszip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '../../shared/contracts.js';
import * as authStore from '../auth/store.js';
import * as session from '../auth/session.js';
import { query } from '../db/pool.js';
import { setUpTestSchema, deleteTestSpace } from '../db/testSchema.js';
import { HttpError } from '../errors.js';
import { putSidecarText, sidecarRelPath, usesSidecar } from '../propsSidecar.js';
import * as pageAccess from '../pageAccess.js';
import { registerRoutes } from '../routes.js';
import { buildSpaceZip } from './spaceZip.js';
import * as storage from '../storage.js';

type Auth = Record<string, string>;

describe('space export route', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let space: string;
  let owner: User;
  let otherAdmin: User;
  let instanceAdmin: User;
  let ownerAuth: Auth;
  let otherAuth: Auth;
  let instanceAuth: Auth;

  const url = () => `/api/admin/spaces/${space}/export.zip`;
  const cookie = async (user: User): Promise<Auth> => ({ cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}` });

  async function put(rel: string, content: string): Promise<void> {
    const abs = path.join(storage.getSpaceDir(space), rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }

  async function names(auth: Auth): Promise<{ zip: JSZip; names: string[] }> {
    const res = await app.inject({ method: 'GET', url: url(), headers: auth });
    expect(res.statusCode).toBe(200);
    const zip = await JSZip.loadAsync(res.rawPayload);
    return { zip, names: Object.keys(zip.files).filter((n) => !zip.files[n].dir) };
  }

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const stamp = Date.now();
    const mk = (name: string, isAdmin: boolean) => authStore.createUser({ email: `zip-${name}-${stamp}@example.com`, name, passwordHash: 'x', isAdmin });
    owner = await mk('owner', false);
    otherAdmin = await mk('other', false);
    instanceAdmin = await mk('inst', true);
    space = (await storage.createSpace(`Zip route ${stamp}`, owner.id)).slug;
    await authStore.setMembership(space, owner.id, 'admin');
    await authStore.setMembership(space, otherAdmin.id, 'admin');

    await put('open.md', '# Open\n\nOPEN ![s](img/shared.png)\n');
    await put('secret.md', '# Secret\n\nSECRET ![o](img/only.png) ![s](img/shared.png)\n');
    await put('secret/child.md', '# Child\n\nCHILD-SECRET\n');
    await put('secret/sidecar.bin', 'SIDECAR');
    await put('img/only.png', 'ONLY-IMG');
    await put('img/shared.png', 'SHARED-IMG');
    await put('.agent/rules.md', '# Rules\n\nAGENT\n');
    await put('open.pdf', '%PDF-1.4 open');
    await put('secret.pdf', '%PDF-1.4 secret');
    await putSidecarText(storage.getSpaceDir(space), 'open.pdf', 'status: OPEN-PROPS\n');
    await putSidecarText(storage.getSpaceDir(space), 'secret.pdf', 'status: SECRET-PROPS\n');
    await storage.scanSpace(space);
    const secret = (await storage.listEntries(space)).find((e) => e.relPath === 'secret.md')!;
    await pageAccess.setAccess(owner, secret, 'restricted', []);
    const secretPdf = (await storage.listEntries(space)).find((e) => e.relPath === 'secret.pdf')!;
    expect(usesSidecar(secretPdf.kind)).toBe(true);
    await pageAccess.setAccess(owner, secretPdf, 'restricted', []);

    ownerAuth = await cookie(owner);
    otherAuth = await cookie(otherAdmin);
    instanceAuth = await cookie(instanceAdmin);

    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
    });
    await app.register(fastifyCookieModule.default);
    await app.register(async (scope) => {
      scope.addHook('onRequest', session.requireSession);
      registerRoutes(scope);
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await deleteTestSpace(space).catch(() => {});
    await teardownSchema();
  });

  it('refuses an instance admin who is not a member of the space', async () => {
    const res = await app.inject({ method: 'GET', url: url(), headers: instanceAuth });
    expect(res.statusCode).toBe(404);
    expect(res.rawPayload.toString('latin1')).not.toContain('SECRET');
  });

  it('refuses an instance admin who is only a viewer there', async () => {
    await authStore.setMembership(space, instanceAdmin.id, 'viewer');
    const res = await app.inject({ method: 'GET', url: url(), headers: instanceAuth });
    expect(res.statusCode).toBe(403);
    await authStore.removeMembership(space, instanceAdmin.id);
  });

  it('leaves out a restricted page, its children, its folder and attachments only it uses', async () => {
    const { names: got, zip } = await names(otherAuth);
    expect(got).toContain('open.md');
    expect(got).toContain('img/shared.png');
    expect(got).toContain('.agent/rules.md');
    expect(got).not.toContain('secret.md');
    expect(got.filter((n) => n.startsWith('secret/'))).toEqual([]);
    expect(got).not.toContain('img/only.png');
    expect(got).not.toContain('secret.pdf');
    expect(got).not.toContain(sidecarRelPath('secret.pdf'));
    expect(got).toContain('open.pdf');
    expect(got).toContain(sidecarRelPath('open.pdf'));
    expect(got.some((n) => n === '.git' || n.startsWith('.git/'))).toBe(false);
    expect(await zip.file('img/shared.png')!.async('string')).toBe('SHARED-IMG');
  });

  it('includes everything for a space admin who holds the restriction, and audits each export', async () => {
    const { names: got } = await names(ownerAuth);
    for (const n of ['open.md', 'secret.md', 'secret/child.md', 'secret/sidecar.bin', 'img/only.png', 'img/shared.png', '.agent/rules.md', 'secret.pdf', sidecarRelPath('secret.pdf'), sidecarRelPath('open.pdf')]) expect(got).toContain(n);

    let rows: Array<{ actor_id: string; meta: { files: number; omittedPages: number } }> = [];
    for (let i = 0; i < 20 && rows.length < 2; i += 1) {
      rows = await query(`SELECT actor_id, meta FROM audit_log WHERE action = 'space.export' AND target = $1 ORDER BY at`, [space]);
      if (rows.length < 2) await new Promise((r) => setTimeout(r, 50));
    }
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.actor_id).sort()).toEqual([owner.id, otherAdmin.id].sort());
    const byActor = new Map(rows.map((r) => [r.actor_id, r.meta]));
    expect(byActor.get(otherAdmin.id)!.omittedPages).toBeGreaterThanOrEqual(2);
    expect(byActor.get(owner.id)!.omittedPages).toBe(0);
    expect(byActor.get(owner.id)!.files).toBeGreaterThan(byActor.get(otherAdmin.id)!.files);
  });

  it('keeps a restricted page that was put on the scan-ignore list out of the archive, unless the viewer passes the rule', async () => {
    await put('ignored.md', '# Ignored\n\nIGNORED-SECRET\n');
    await storage.scanSpace(space);
    const page = (await storage.listEntries(space)).find((e) => e.relPath === 'ignored.md')!;
    await pageAccess.setAccess(owner, page, 'restricted', []);
    await storage.setSpaceScanSettings(space, { scanIgnore: ['ignored.md'] });
    expect((await storage.listEntries(space)).some((e) => e.relPath === 'ignored.md')).toBe(false);
    try {
      const outsider = await buildSpaceZip(space, otherAdmin);
      expect(Object.keys((await JSZip.loadAsync(outsider.archive)).files)).not.toContain('ignored.md');
      const base = await buildSpaceZip(space, owner);
      expect(Object.keys((await JSZip.loadAsync(base.archive)).files)).toContain('ignored.md');
      expect(outsider.omittedPages).toBeGreaterThanOrEqual(3);
    } finally {
      await storage.setSpaceScanSettings(space, { scanIgnore: [] });
    }
  });
});
