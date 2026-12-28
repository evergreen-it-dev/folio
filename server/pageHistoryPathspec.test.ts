/**
 * The history of a page lists the versions of that page's file only, also when the file's name holds characters that git
 * reads as wildcards (`*` and `?` are allowed in the name of a new page).
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as storage from './storage.js';
import { startGitSpaceApp, type GitSpaceApp } from './testGitSpace.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('page history of a page whose file name holds wildcards', () => {
  let t: GitSpaceApp;
  let owner: User;
  let member: User;

  beforeAll(async () => {
    t = await startGitSpaceApp();
    owner = await t.user('Owner');
    member = await t.user('Member');
  });
  afterAll(() => t?.close());

  const restrict = (id: string) => t.ok(owner, 'PUT', `/api/pages/${id}/access`, { visibility: 'restricted', grants: [] });
  const create = (who: User, space: string, fileStem: string) =>
    t.ok<{ id: string; path: string }>(who, 'POST', '/api/pages', { space, parentPath: '', title: 'Mine', kind: 'doc', fileStem });

  /** Everything `who` can read through the history of page `id`: every version it lists. */
  async function versions(who: User, id: string): Promise<string> {
    const { history } = await t.ok<{ history: Array<{ sha: string }> }>(who, 'GET', `/api/pages/${id}/history`);
    expect(history.length).toBeGreaterThan(0);
    return (await Promise.all(history.map(async ({ sha }) => (await t.call(who, 'GET', `/api/pages/${id}/history/${sha}`)).body))).join('\n');
  }

  /** A vault dropped into data/repos and registered at start: a local space, ids kept out of the files. */
  async function vault() {
    const slug = `vault-${t.tag()}`;
    const dir = storage.getRepoDir(slug);
    t.spaces.push(slug);
    await fs.mkdir(path.join(dir, '.obsidian'), { recursive: true });
    await fs.mkdir(path.join(dir, 'hr'));
    await fs.writeFile(path.join(dir, 'home.md'), '# Home\n');
    await fs.writeFile(path.join(dir, 'hr', 'salaries.md'), '# Salaries\n\nnothing yet\n');
    await storage.registerReposOnBoot([slug]);
    await storage.setSpaceRootPathCache(slug, '', true); // what a start reads back from the row for a vault
    expect(storage.isLightFootprintSpace(slug)).toBe(true);
    await storage.scanSpaceForBoot(slug);
    await authStore.setMembership(slug, owner.id, 'editor');
    await authStore.setMembership(slug, member.id, 'editor');
    const secret = await t.pageAt(slug, 'hr/salaries.md');
    await restrict(secret);
    return { slug, secret };
  }
  const edit = async (space: string, id: string, markdown: string) => {
    await t.ok(owner, 'PUT', `/api/pages/${id}`, { markdown });
    await t.sync(owner, space);
  };

  it('does not show a restricted page edited after the page was made', async () => {
    const { slug, secret } = await vault();
    const mine = await create(member, slug, 'hr?salaries');
    await t.sync(member, slug);
    await edit(slug, secret, '# Salaries\n\nRESTRICTED-TEXT\n');
    expect((await t.call(member, 'GET', `/api/pages/${secret}`)).statusCode).toBe(404);
    expect((await t.call(member, 'GET', `/api/pages/${secret}/history`)).statusCode).toBe(404);
    expect(await versions(member, mine.id)).not.toContain('RESTRICTED-TEXT');
  });

  it('does not show what a restricted page held before the page was made', async () => {
    const { slug, secret } = await vault();
    await edit(slug, secret, '# Salaries\n\nRESTRICTED-TEXT\n');
    await edit(slug, secret, '# Salaries\n\nremoved again\n');
    // Two files of one commit match the name: the commit that made the page is then no boundary of its history.
    const mine = await create(member, slug, 'hr?salaries');
    await create(member, slug, 'hr-salaries');
    await t.sync(member, slug);
    expect(await versions(member, mine.id)).not.toContain('RESTRICTED-TEXT');
  });

  it('does not show the .agent pages of a space cloned from a repository', async () => {
    const s = await t.clonedSpace({ 'index.md': '# Home\n', '.agent/instructions.md': '# Rules\n\nADMIN-ONLY-TEXT\n' }, [[member, 'editor']]);
    const rules = await t.pageAt(s.slug, '.agent/instructions.md');
    expect((await t.call(member, 'GET', `/api/pages/${rules}`)).statusCode).toBe(404);
    const mine = await create(member, s.slug, '?agent?instructions');
    await create(member, s.slug, '-agent-instructions');
    await t.sync(member, s.slug);
    expect(await versions(member, mine.id)).not.toContain('ADMIN-ONLY-TEXT');
  });

  it('does not show a restricted base of an ordinary space', async () => {
    const { slug } = await t.localSpace(owner, [[member, 'editor']]);
    const base = (who: User, title: string, name: string) =>
      t.ok<{ id: string; path: string }>(who, 'POST', '/api/pages', { space: slug, parentPath: '', title, kind: 'base', base: `views:\n  - type: table\n    name: ${name}\n` });
    const mine = await base(member, '*', 'Mine');
    await t.sync(member, slug);
    const secret = await base(owner, 'Payroll', 'RESTRICTED-VIEW');
    await restrict(secret.id);
    await t.sync(owner, slug);
    expect((await t.call(member, 'GET', `/api/pages/${secret.id}`)).statusCode).toBe(404);
    expect(await versions(member, mine.id)).not.toContain('RESTRICTED-VIEW');
  });

  it('does not show a restricted document of an ordinary space, whose files carry their page id', async () => {
    const { slug } = await t.localSpace(owner, [[member, 'editor']]);
    const mine = await create(member, slug, 'sala*');
    await t.sync(member, slug);
    const secret = await t.newDoc(owner, slug, 'Salaries', '# Salaries\n\nRESTRICTED-TEXT\n');
    await restrict(secret.id);
    await t.sync(owner, slug);
    const { history } = await t.ok<{ history: Array<{ sha: string }> }>(member, 'GET', `/api/pages/${mine.id}/history`);
    const shas = [...history.map((h) => h.sha), (await t.sh(storage.getRepoDir(slug), ['rev-parse', 'HEAD'])).trim()];
    const seen = await Promise.all(shas.map(async (sha) => (await t.call(member, 'GET', `/api/pages/${mine.id}/history/${sha}`)).body));
    expect(seen.join('\n')).not.toContain('RESTRICTED-TEXT');
  });
});
