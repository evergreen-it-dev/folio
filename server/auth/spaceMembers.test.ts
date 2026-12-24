/**
 * Space membership API (docs/spec-access.md §8): managed by canAdministerSpace — an instance admin or an admin member
 * of the space — and that is ALL an instance admin gets: no content access through it.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { setUpTestSchema } from '../db/testSchema.js';
import { query } from '../db/pool.js';
import { HttpError } from '../errors.js';
import { registerProtectedAuthRoutes } from './routes.js';
import * as session from './session.js';
import * as store from './store.js';

const fastifyCookie = fastifyCookieModule.default;

describe('space members API', () => {
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  const space = 'members-space';
  let n = 0;

  async function newUser(name: string, isAdmin = false) {
    const user = await store.createUser({ email: `${name}-${n++}@members.test`, name, passwordHash: 'x', isAdmin });
    const { token } = await store.createSession(user.id);
    return { user, cookie: `${session.SESSION_COOKIE_NAME}=${token}` };
  }
  const call = (method: 'GET' | 'PUT' | 'DELETE' | 'POST' | 'PATCH', url: string, headers: Record<string, string>, payload?: unknown) =>
    app.inject({ method, url, headers, ...(payload ? { payload } : {}) });

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    app = Fastify({ logger: false });
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status(500).send({ error: String(err) });
    });
    await app.register(fastifyCookie);
    await app.register(async (scope) => {
      scope.addHook('onRequest', session.requireSession);
      registerProtectedAuthRoutes(scope);
    });
    await app.ready();
    await query("INSERT INTO spaces (slug, name, visibility) VALUES ($1, 'Members space', 'private')", [space]);
  });
  afterAll(async () => {
    await app.close();
    await teardown();
  });

  it('an instance admin who is not a member lists, adds, changes and removes members', async () => {
    const boss = await newUser('boss', true);
    const spaceAdmin = await newUser('spaceadmin');
    const guest = await newUser('guest');
    await store.setMembership(space, spaceAdmin.user.id, 'admin');

    const list = await call('GET', `/api/spaces/${space}/members`, { cookie: boss.cookie });
    expect(list.statusCode).toBe(200);
    expect(list.json().members.map((m: { user: { id: string } }) => m.user.id)).toEqual([spaceAdmin.user.id]);

    const added = await call('PUT', `/api/spaces/${space}/members/${guest.user.id}`, { cookie: boss.cookie }, { role: 'editor' });
    expect(added.statusCode).toBe(200);
    expect(await store.getMembershipRole(space, guest.user.id)).toBe('editor');

    const removed = await call('DELETE', `/api/spaces/${space}/members/${guest.user.id}`, { cookie: boss.cookie });
    expect(removed.statusCode).toBe(200);
    expect(await store.getMembershipRole(space, guest.user.id)).toBeUndefined();

    // The last-admin guard still holds.
    const last = await call('DELETE', `/api/spaces/${space}/members/${spaceAdmin.user.id}`, { cookie: boss.cookie });
    expect(last.statusCode).toBe(409);
  });

  it('being an instance admin gives no content access to the space', async () => {
    const boss = await newUser('boss2', true);
    expect(await session.effectiveRole(boss.user, space)).toBeUndefined();
    expect(await session.canAdministerSpace(boss.user, space)).toBe(true);
    await expect(session.requireSpaceRole({ authUser: boss.user } as never, space, 'viewer')).rejects.toMatchObject({ status: 404 });
  });

  it('a space admin manages members; a plain member gets 403; an outsider and an unknown space 404', async () => {
    const spaceAdmin = await newUser('sadmin');
    const editor = await newUser('editor');
    const outsider = await newUser('outsider');
    const target = await newUser('target');
    await store.setMembership(space, spaceAdmin.user.id, 'admin');
    await store.setMembership(space, editor.user.id, 'editor');

    expect((await call('GET', `/api/spaces/${space}/members`, { cookie: spaceAdmin.cookie })).statusCode).toBe(200);
    expect((await call('PUT', `/api/spaces/${space}/members/${target.user.id}`, { cookie: spaceAdmin.cookie }, { role: 'viewer' })).statusCode).toBe(200);
    for (const [who, status] of [[editor, 403], [outsider, 404]] as const) {
      expect((await call('GET', `/api/spaces/${space}/members`, { cookie: who.cookie })).statusCode).toBe(status);
      expect((await call('PUT', `/api/spaces/${space}/members/${target.user.id}`, { cookie: who.cookie }, { role: 'admin' })).statusCode).toBe(status);
      expect((await call('DELETE', `/api/spaces/${space}/members/${target.user.id}`, { cookie: who.cookie })).statusCode).toBe(status);
    }
    expect(await store.getMembershipRole(space, target.user.id)).toBe('viewer');

    const boss = await newUser('boss3', true);
    expect((await call('GET', '/api/spaces/no-such-space/members', { cookie: boss.cookie })).statusCode).toBe(404);
  });

  it('a personal access token is still refused (cookie sessions only)', async () => {
    const boss = await newUser('boss4', true);
    const pat = await store.createApiToken(boss.user.id, 'ci', ['read', 'write']);
    const res = await call('GET', `/api/spaces/${space}/members`, { authorization: `Bearer ${pat.token}` });
    expect(res.statusCode).toBe(403);
  });

  /** Audit rows are written fire-and-forget: wait until `count` rows about this person are there, oldest first. */
  async function auditAbout(userId: string, count: number) {
    const read = () =>
      query<{ actor_id: string | null; action: string; target: string; meta: Record<string, unknown> }>(
        "SELECT actor_id, action, target, meta FROM audit_log WHERE meta ->> 'targetUserId' = $1 ORDER BY id",
        [userId],
      );
    await vi.waitFor(async () => expect((await read()).length).toBeGreaterThanOrEqual(count), { timeout: 3000 });
    return read();
  }

  it('every role change of a single member is in the audit log, an instance admin letting themselves in as such', async () => {
    const boss = await newUser('boss5', true);
    const keeper = await newUser('keeper');
    const person = await newUser('person');
    await store.setMembership(space, keeper.user.id, 'admin');
    const url = (id: string) => `/api/spaces/${space}/members/${id}`;

    await call('PUT', url(person.user.id), { cookie: keeper.cookie }, { role: 'viewer' });
    await auditAbout(person.user.id, 1);
    await call('PUT', url(person.user.id), { cookie: boss.cookie }, { role: 'editor' });
    await auditAbout(person.user.id, 2);
    await call('DELETE', url(person.user.id), { cookie: boss.cookie });
    expect(await auditAbout(person.user.id, 3)).toEqual([
      { actor_id: keeper.user.id, action: 'access.grant', target: space, meta: { targetUserId: person.user.id, role: 'viewer', previousRole: null } },
      { actor_id: boss.user.id, action: 'access.grant', target: space, meta: { targetUserId: person.user.id, role: 'editor', previousRole: 'viewer' } },
      { actor_id: boss.user.id, action: 'access.revoke', target: space, meta: { targetUserId: person.user.id, previousRole: 'editor' } },
    ]);

    await call('PUT', url(boss.user.id), { cookie: boss.cookie }, { role: 'viewer' });
    expect(await auditAbout(boss.user.id, 1)).toEqual([
      { actor_id: boss.user.id, action: 'access.self_grant', target: space, meta: { targetUserId: boss.user.id, role: 'viewer', previousRole: null } },
    ]);
    // The space's own feed names the event too.
    expect((await store.listAccessLogForSpace(space)).some((e) => e.action === 'access.self_grant' && e.actorId === boss.user.id)).toBe(true);

    // A refused change leaves no record.
    const outsider = await newUser('outsider2');
    expect((await call('PUT', url(person.user.id), { cookie: outsider.cookie }, { role: 'admin' })).statusCode).toBe(404);
    expect(await auditAbout(person.user.id, 3)).toHaveLength(3);
  });

  it('a new account with roles, instance-admin changes and a set password are recorded, the password itself never', async () => {
    const boss = await newUser('boss6', true);
    const password = 'marker-password-one';
    const created = await call('POST', '/api/users', { cookie: boss.cookie }, {
      email: 'new-person@example.com', name: 'New Person', password, isAdmin: true, memberships: [{ space, role: 'editor' }],
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const first = await auditAbout(id, 2);
    expect(first.map((e) => e.action).sort()).toEqual(['access.grant', 'user.admin_grant']);
    expect(first.find((e) => e.action === 'access.grant')).toMatchObject({ actor_id: boss.user.id, target: space, meta: { role: 'editor', previousRole: null } });

    const patch = (payload: unknown) => call('PATCH', `/api/users/${id}`, { cookie: boss.cookie }, payload);
    expect((await patch({ isAdmin: false })).statusCode).toBe(200);
    await auditAbout(id, 3);
    expect((await patch({ password: 'marker-password-two' })).statusCode).toBe(200);
    await auditAbout(id, 4);
    // Nothing changes: no record. The last patch is the marker that the one before it had its time.
    expect((await patch({ isAdmin: false, name: 'New Name' })).statusCode).toBe(200);
    expect((await patch({ isAdmin: true })).statusCode).toBe(200);
    const all = await auditAbout(id, 5);
    expect(all.slice(2).map((e) => [e.action, e.actor_id, e.target])).toEqual([
      ['user.admin_revoke', boss.user.id, id],
      ['user.password_set', boss.user.id, id],
      ['user.admin_grant', boss.user.id, id],
    ]);
    const stored = JSON.stringify(all);
    expect(stored).not.toContain('marker-password');
    expect(stored).not.toContain((await store.findStoredUserById(id))!.passwordHash!);
  });
});
