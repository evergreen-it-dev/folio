/** What the access log of a space says when a role in it comes from an invite, compared with the members route. */
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import * as fastifyMultipartModule from '@fastify/multipart';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AccessLogEntry } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import { registerPublicInviteRoutes } from './routes.js';

describe('the access log of a space and roles given by an invite', () => {
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  let owner: { id: string; cookie: string };
  let counter = 0;
  const spaces: string[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => reply.status(err instanceof HttpError ? err.status : 500).send({ error: err instanceof Error ? err.message : 'internal error' }));
    await app.register(fastifyMultipartModule.default);
    await app.register(fastifyCookieModule.default);
    registerPublicInviteRoutes(app);
    await app.register(async (scope) => registerProtectedRoutes(scope, { skipBootBackfill: true }));
    await app.ready();
    owner = await account('owner', false);
  }, 60_000);

  afterAll(async () => {
    for (const slug of spaces) await deleteTestSpace(slug);
    await app?.close();
    await teardown();
  });

  async function account(name: string, isAdmin: boolean) {
    const user = await authStore.createUser({ email: `${name}${++counter}@acme.example`, name, passwordHash: 'x', isAdmin });
    return { id: user.id, cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}` };
  }

  async function call<T>(method: 'GET' | 'POST' | 'PUT', url: string, cookie: string, payload?: object): Promise<T> {
    const res = await app.inject({ method, url, headers: { cookie }, payload });
    expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
    return res.json() as T;
  }

  /** A private space of `owner`, who is its only member. */
  async function space(): Promise<string> {
    const { slug } = await call<{ slug: string }>('POST', '/api/spaces', owner.cookie, { name: `Private ${++counter} ${Date.now()}` });
    spaces.push(slug);
    return slug;
  }

  const inviteInto = async (slug: string, cookie: string) =>
    (await call<{ url: string }>('POST', '/api/invites', cookie, { memberships: [{ space: slug, role: 'admin' }], maxUses: 0 })).url.split('/').pop()!;

  /** The log as the owner of the space reads it. Audit rows are written without waiting, hence the polling. */
  const logged = (slug: string, action: string, targetUserId: string) =>
    vi.waitFor(async () => {
      const { entries } = await call<{ entries: AccessLogEntry[] }>('GET', `/api/spaces/${slug}/access-log`, owner.cookie);
      expect(entries.map((e) => [e.action, e.meta.targetUserId])).toContainEqual([action, targetUserId]);
    }, 2000);

  it('shows an instance administrator who gives themselves a role on the members route', async () => {
    const slug = await space();
    const admin = await account('admin', true);
    await call('PUT', `/api/spaces/${slug}/members/${admin.id}`, admin.cookie, { role: 'admin' });
    await logged(slug, 'access.self_grant', admin.id);
  });

  it('shows an instance administrator who gives themselves a role by accepting their own invite', async () => {
    const slug = await space();
    const admin = await account('admin', true);
    expect(await authStore.getMembershipRole(slug, admin.id)).toBeUndefined();
    const state = await call<{ memberships: Record<string, string> }>('POST', `/api/invite/${await inviteInto(slug, admin.cookie)}/accept-existing`, admin.cookie);
    expect(state.memberships[slug]).toBe('admin');
    await logged(slug, 'access.self_grant', admin.id);
  });

  it('shows the higher role a member takes from an invite, with the role before, and nothing when the invite gives no more', async () => {
    const slug = await space();
    const member = await account('member', false);
    await authStore.setMembership(slug, member.id, 'viewer');
    const token = await inviteInto(slug, owner.cookie);
    await call('POST', `/api/invite/${token}/accept-existing`, member.cookie);
    await call('POST', `/api/invite/${token}/accept-existing`, member.cookie);
    await logged(slug, 'access.grant', member.id);
    const { entries } = await call<{ entries: AccessLogEntry[] }>('GET', `/api/spaces/${slug}/access-log`, owner.cookie);
    expect(entries.filter((e) => e.meta.targetUserId === member.id).map((e) => [e.action, e.actorId, e.meta.role, e.meta.previousRole])).toEqual([['access.grant', member.id, 'admin', 'viewer']]);
  });

  it('shows the person who joined with a new account', async () => {
    const slug = await space();
    const token = await inviteInto(slug, owner.cookie);
    const res = await app.inject({ method: 'POST', url: `/api/invite/${token}/accept`, payload: { email: `guest${++counter}@partner.example`, name: 'Guest', username: `guest${counter}`, password: 'correct horse battery' } });
    expect(res.statusCode).toBe(201);
    await logged(slug, 'access.grant', res.json<{ user: { id: string } }>().user.id);
  });

  it('records the instance administrator right that an invite gives to a new account', async () => {
    const admin = await account('admin', true);
    const { url } = await call<{ url: string }>('POST', '/api/invites', admin.cookie, { memberships: [], isAdmin: true });
    const res = await app.inject({ method: 'POST', url: `/api/invite/${url.split('/').pop()}/accept`, payload: { email: `ada${++counter}@acme.example`, name: 'Ada', username: `ada${counter}`, password: 'correct horse battery' } });
    expect(res.statusCode).toBe(201);
    const { id } = res.json<{ user: { id: string } }>().user;
    await vi.waitFor(async () => expect(await query("SELECT actor_id FROM audit_log WHERE action = 'user.admin_grant' AND target = $1", [id])).toEqual([{ actor_id: id }]), 2000);
  });
});
