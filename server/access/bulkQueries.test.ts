/**
 * POST /api/access/bulk must not be a timing probe for a private space: an unknown slug and a private space the
 * caller cannot see run the SAME queries, and a repeated space is resolved once per batch.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '../../shared/contracts.js';
import { applyAccessBulk } from './routes.js';
import * as authStore from '../auth/store.js';
import { getPool } from '../db/pool.js';
import { setUpTestSchema } from '../db/testSchema.js';
import * as storage from '../storage.js';

describe('applyAccessBulk issues the same queries for unknown and private spaces', () => {
  let teardown: () => Promise<void>;
  let outsider: User;
  let target: User;
  let priv: string;
  const UNKNOWN = 'no-such-space-bulk-queries';

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    const stamp = Date.now();
    const mk = (name: string) => authStore.createUser({ email: `bulkq-${name}-${stamp}@example.com`, name, passwordHash: 'x', isAdmin: false });
    const owner = await mk('owner');
    outsider = await mk('outsider');
    target = await mk('target');
    priv = (await storage.createSpace(`Bulk queries ${stamp}`, owner.id)).slug;
    await authStore.setMembership(priv, owner.id, 'admin');
  });
  afterAll(async () => teardown());

  async function queriesFor(spaces: string[]): Promise<string[]> {
    const spy = vi.spyOn(getPool(), 'query');
    try {
      const result = await applyAccessBulk(outsider, { changes: spaces.map((space) => ({ space, userId: target.id, role: 'editor' as const })) });
      expect(result.applied).toEqual([]);
      expect(result.errors.map((e) => e.error)).toEqual(spaces.map(() => 'space not found or not administered'));
      return spy.mock.calls.map((c) => (typeof c[0] === 'string' ? c[0] : (c[0] as { text: string }).text));
    } finally {
      spy.mockRestore();
    }
  }

  it('an unknown space and a private space run exactly the same queries', async () => {
    const unknown = await queriesFor([UNKNOWN]);
    const hidden = await queriesFor([priv]);
    expect(unknown.length).toBeGreaterThan(0);
    expect([...hidden].sort()).toEqual([...unknown].sort());
  });

  it('a space repeated across rows is resolved once, for both kinds', async () => {
    expect((await queriesFor([UNKNOWN, UNKNOWN, UNKNOWN])).length).toBe((await queriesFor([UNKNOWN])).length);
    expect((await queriesFor([priv, priv, priv])).length).toBe((await queriesFor([priv])).length);
    // Different spaces cost one resolution each, and the unknown/private mix costs the same as two of either.
    expect((await queriesFor([UNKNOWN, priv])).length).toBe((await queriesFor([UNKNOWN])).length * 2);
  });

  it('a caller who demotes themself in row 1 is judged on the new role in row 2: only row 1 applies', async () => {
    const stamp = Date.now();
    const mk = (name: string) => authStore.createUser({ email: `bulkq-self-${name}-${stamp}@example.com`, name, passwordHash: 'x', isAdmin: false });
    const admin = await mk('admin');
    const other = await mk('other');
    const newcomer = await mk('newcomer');
    const space = (await storage.createSpace(`Bulk self demote ${stamp}`, admin.id)).slug;
    await authStore.setMembership(space, admin.id, 'admin');
    await authStore.setMembership(space, other.id, 'admin');
    const result = await applyAccessBulk(admin, {
      changes: [
        { space, userId: admin.id, role: 'viewer' },
        { space, userId: newcomer.id, role: 'admin' },
      ],
    });
    expect(result.applied.map((a) => a.userId)).toEqual([admin.id]);
    expect(result.errors.map((e) => e.error)).toEqual(['requires instance admin, or admin role in this space']);
    expect(await authStore.getMembershipRole(space, newcomer.id)).toBeUndefined();
    expect(await authStore.getMembershipRole(space, admin.id)).toBe('viewer');
  });
});
