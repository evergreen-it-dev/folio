/**
 * POST /api/forms/:id/submit must require access to the form's PAGE, not only to its space: a space viewer for whom
 * the page is restricted (page access) or lives under `.agent/**` cannot submit. The responses table's own role is
 * never required (people submit without seeing the responses). Real routes, real sessions, real PG + fs.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ApiTokenScope, TableColumn, User } from '../../shared/contracts.js';
import * as authStore from '../auth/store.js';
import * as session from '../auth/session.js';
import { setUpTestSchema, deleteTestSpace } from '../db/testSchema.js';
import { HttpError } from '../errors.js';
import * as pageAccess from '../pageAccess.js';
import * as shares from '../shares.js';
import * as storage from '../storage.js';
import * as tables from '../tables/service.js';
import { registerPublicFormRoutes } from './routes.js';

type Auth = Record<string, string>;

describe('POST /api/forms/:id/submit requires access to the form page', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let space: string;
  let owner: User;
  let viewer: User;
  let viewerAuth: Auth;
  let adminAuth: Auth;
  let tableMeta: Record<string, string>; // formId -> paired table id
  const forms: Record<'open' | 'restricted' | 'agent' | 'tableHidden' | 'public', string> = { open: '', restricted: '', agent: '', tableHidden: '', public: '' };
  const tableIds: Record<string, string> = {};

  async function makeForm(parentPath: string, title: string): Promise<string> {
    const columns: TableColumn[] = [{ id: 'name', name: 'Name', type: 'text' }];
    const table = await storage.createPage({ space, parentPath, title, kind: 'table', columns });
    const form = await storage.createFormFromTable(table.id);
    tableIds[form.id] = table.id;
    return form.id;
  }
  const rowCount = async (formId: string) => (await tables.getTableSnapshot(tableIds[formId])).rows.length;
  const submit = (formId: string, headers: Auth, extra: Record<string, unknown> = {}) =>
    app.inject({ method: 'POST', url: `/api/forms/${formId}/submit`, payload: { values: { name: 'Ann' }, ...extra }, headers });

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const stamp = Date.now();
    const mk = (name: string) => authStore.createUser({ email: `form-submit-${name}-${stamp}@example.com`, name, passwordHash: 'x', isAdmin: false });
    owner = await mk('owner');
    viewer = await mk('viewer');
    space = (await storage.createSpace(`Form submit ACL ${stamp}`, owner.id)).slug;
    await authStore.setMembership(space, owner.id, 'admin');
    await authStore.setMembership(space, viewer.id, 'viewer');
    const cookie = async (user: User): Promise<Auth> => ({ cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}` });
    viewerAuth = await cookie(viewer);
    adminAuth = await cookie(owner);

    forms.open = await makeForm('', 'Open');
    forms.restricted = await makeForm('', 'Restricted');
    // Form created first: its paired table nests UNDER it, so restricting the table leaves the form page open.
    const paired = await storage.createPage({ space, parentPath: '', title: 'Table hidden', kind: 'form' });
    forms.tableHidden = paired.id;
    const pairedForm = await storage.readFreshFormDoc(paired.id);
    tableIds[paired.id] = (await storage.getEntryIdByExactPath(space, pairedForm.table))!;
    forms.public = await makeForm('', 'Public');
    forms.agent = await makeForm('.agent', 'Agent');
    await storage.scanSpace(space);

    await pageAccess.setAccess(owner, await storage.requireEntry(forms.restricted), 'restricted', []);
    // A responses table hidden from the submitter is a legitimate setup: the form page stays readable.
    await pageAccess.setAccess(owner, await storage.requireEntry(tableIds[forms.tableHidden]), 'restricted', []);
    const pub = await storage.readFreshFormDoc(forms.public);
    await storage.writeFormDoc(forms.public, { ...pub, public: true });

    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
    });
    await app.register(fastifyCookieModule.default);
    registerPublicFormRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await deleteTestSpace(space).catch(() => {});
    await teardownSchema();
  });

  it('precondition: the viewer cannot read the restricted and the .agent form pages', async () => {
    expect(await session.effectivePageRole(viewer, await storage.requireEntry(forms.open))).toBe('viewer');
    expect(await session.effectivePageRole(viewer, await storage.requireEntry(forms.restricted))).toBeUndefined();
    expect(await session.effectivePageRole(viewer, await storage.requireEntry(forms.agent))).toBeUndefined();
  });

  it('a space viewer with access to the form page submits (201) and the row lands', async () => {
    const res = await submit(forms.open, viewerAuth);
    expect(res.statusCode).toBe(201);
    expect(await rowCount(forms.open)).toBe(1);
  });

  it('a space viewer may submit when only the responses table is restricted from them', async () => {
    const res = await submit(forms.tableHidden, viewerAuth);
    expect(res.statusCode).toBe(201);
    expect(await rowCount(forms.tableHidden)).toBe(1);
  });

  it('a space viewer whose access to the form page is restricted gets 404 (no role on that page) and no row is written', async () => {
    const res = await submit(forms.restricted, viewerAuth);
    expect(res.statusCode).toBe(404);
    expect(await rowCount(forms.restricted)).toBe(0);
  });

  it('the page owner (space admin) still submits to the restricted form', async () => {
    expect((await submit(forms.restricted, adminAuth)).statusCode).toBe(201);
    expect(await rowCount(forms.restricted)).toBe(1);
  });

  it('a space viewer on a .agent form gets 404 (never 403) and no row is written', async () => {
    const res = await submit(forms.agent, viewerAuth);
    expect(res.statusCode).toBe(404);
    expect(await rowCount(forms.agent)).toBe(0);
  });

  it('a space admin submits to a .agent form (201)', async () => {
    expect((await submit(forms.agent, adminAuth)).statusCode).toBe(201);
    expect(await rowCount(forms.agent)).toBe(1);
  });

  it('a token submits only with the write scope, whoever owns it; a refused call writes no row', async () => {
    const pat = async (user: User, scopes: ApiTokenScope[]): Promise<Auth> => ({
      authorization: `Bearer ${(await authStore.createApiToken(user.id, scopes.join('+'), scopes)).token}`,
    });
    const before = await rowCount(forms.open);
    for (const user of [viewer, owner]) {
      expect((await submit(forms.open, await pat(user, ['read']))).statusCode).toBe(403);
    }
    expect(await rowCount(forms.open)).toBe(before);
    expect((await submit(forms.open, await pat(viewer, ['read', 'write']))).statusCode).toBe(201);
    expect(await rowCount(forms.open)).toBe(before + 1);
  });

  it('the anonymous share-token path is unchanged', async () => {
    const share = await shares.createShareLink(forms.public, owner.id, 'view', 'http://localhost');
    const shareToken = share.url.split('/share/')[1];
    expect((await submit(forms.public, {}, { shareToken })).statusCode).toBe(201);
    expect(await rowCount(forms.public)).toBe(1);
    expect((await submit(forms.public, {}, { shareToken: 'nope' })).statusCode).toBe(404);
    expect((await submit(forms.public, {})).statusCode).toBe(404);
    expect(await rowCount(forms.public)).toBe(1);
  });

  it('a guest with a VALID share token for a non-public form keeps the localized 403; a bad or missing token is the uniform 404', async () => {
    const before = await rowCount(forms.open);
    const share = await shares.createShareLink(forms.open, owner.id, 'view', 'http://localhost');
    const shareToken = share.url.split('/share/')[1];
    const valid = await submit(forms.open, {}, { shareToken });
    expect(valid.statusCode).toBe(403);
    expect(valid.json().error).toMatch(/does not accept anonymous submissions/);
    // A token minted for ANOTHER page proves nothing about this one.
    const other = await shares.createShareLink(forms.public, owner.id, 'view', 'http://localhost');
    expect((await submit(forms.open, {}, { shareToken: other.url.split('/share/')[1] })).statusCode).toBe(404);
    expect((await submit(forms.open, {}, { shareToken: 'nope' })).statusCode).toBe(404);
    expect((await submit(forms.open, {})).statusCode).toBe(404);
    expect(await rowCount(forms.open)).toBe(before);
  });

  it('a Teams-tab session: foreign or missing Origin is refused (403, no row); the instance origin submits', async () => {
    const teams = await authStore.createSession(viewer.id, {}, { teams: true });
    const teamsAuth: Auth = { cookie: `${session.SESSION_COOKIE_NAME}=${teams.token}` };
    const before = await rowCount(forms.open);
    for (const origin of ['https://evil.example', undefined]) {
      const res = await submit(forms.open, { ...teamsAuth, ...(origin ? { origin } : {}) });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: 'cross-origin request refused' });
    }
    expect(await rowCount(forms.open)).toBe(before);
    const ok = await submit(forms.open, { ...teamsAuth, origin: 'https://folio.test', host: 'folio.test' });
    expect(ok.statusCode).toBe(201);
    expect(await rowCount(forms.open)).toBe(before + 1);
  });

  it('a normal (non-Teams) session is unaffected by a foreign Origin', async () => {
    const before = await rowCount(forms.open);
    expect((await submit(forms.open, { ...viewerAuth, origin: 'https://evil.example' })).statusCode).toBe(201);
    expect(await rowCount(forms.open)).toBe(before + 1);
  });
});
