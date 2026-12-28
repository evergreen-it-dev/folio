/**
 * A file nobody owns yet is closed while the only page that shows it is restricted (fileAccess.ts). When the index write
 * or the read of that page fails, the answer is not known: it has to stay closed.
 *
 * `owner` administers the space, `mallory` edits it and is shut out of the restricted page.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { routeKit, type Person } from './routeTestKit.js';
import * as storage from './storage.js';

describe('files of a restricted page whose index write or read failed', { timeout: 60_000 }, () => {
  let k: Awaited<ReturnType<typeof routeKit>>;
  let owner: Person;
  let mallory: Person;

  beforeAll(async () => {
    k = await routeKit();
    [owner, mallory] = [await k.person('owner'), await k.person('mallory')];
  }, 60_000);
  afterAll(() => k?.close(), 60_000);

  const FILE = 'media/chart.png';
  /** A file that came with the repository, and a restricted page that does not name it yet. */
  async function setUp(): Promise<{ space: string; id: string }> {
    const space = await k.space(owner, [mallory]);
    await k.arrive(space, FILE, 'CHART');
    const { id } = await k.page(owner, space, 'Plan');
    await k.restrict(owner, id);
    expect((await k.call(mallory, 'GET', `/api/pages/${id}`)).status).toBe(404);
    return { space, id };
  }
  const write = (id: string, markdown: string) => k.ok(owner, 'PUT', `/api/pages/${id}`, { markdown });

  it.each([
    ['an ordinary heading', 'Figures'],
    ['a heading of 6000 characters', randomBytes(3000).toString('hex')],
  ])('embedded by name below %s: closed', async (_name, heading) => {
    const { space, id } = await setUp();
    await write(id, `# Plan\n\n## ${heading}\n\n![[chart.png]]\n`);
    expect((await k.file(mallory, space, FILE)).status).toBe(404);
  });

  it.each([
    ['an ordinary tag', 'figures'],
    ['a tag of 6000 characters', `t${randomBytes(3000).toString('hex')}`],
  ])('embedded by name next to %s: closed', async (_name, tag) => {
    const { space, id } = await setUp();
    await write(id, `# Plan\n\n#${tag}\n\n![[chart.png]]\n`);
    expect((await k.file(mallory, space, FILE)).status).toBe(404);
  });

  it.each([
    ['a block id of 6000 characters', `Text ^${randomBytes(3000).toString('hex')}`],
    ['a link to a path of 6000 characters', `[x](${randomBytes(3000).toString('hex')}.png)`],
  ])('embedded by name next to %s: closed', async (_name, text) => {
    const { space, id } = await setUp();
    await write(id, `# Plan\n\n${text}\n\n![[chart.png]]\n`);
    expect((await k.file(mallory, space, FILE)).status).toBe(404);
  });

  it('a link to a heading of 6000 characters still finds it', async () => {
    const { space, id } = await setUp();
    const heading = randomBytes(3000).toString('hex');
    await write(id, `# Plan\n\n## ${heading}\n`);
    const from = await k.page(owner, space, 'From');
    await write(from.id, `[x](plan.md#${heading})\n`);
    expect(await k.query('SELECT fragment_resolved AS ok FROM page_links WHERE source_page_id = $1', [from.id])).toEqual([{ ok: true }]);
  });

  it('a page whose rows an earlier version could not write is indexed by the next scan', async () => {
    const { space } = await setUp();
    await k.arrive(space, 'named.md', '# Named\n\n![[chart.png]]\n');
    const id = (await storage.getEntryIdByExactPath(space, 'named.md'))!;
    await k.restrict(owner, id);
    expect((await k.file(mallory, space, FILE)).status).toBe(404);
    // As left by a failed write: the page is as new as its file, its links are not there and nothing owns the file.
    await k.query('DELETE FROM page_files WHERE space_slug = $1', [space]);
    await k.query('DELETE FROM page_links WHERE source_page_id = $1', [id]);
    await k.query('UPDATE pages_index SET meta_version = 3 WHERE id = $1', [id]);
    expect((await k.file(mallory, space, FILE)).status).toBe(200);
    await storage.scanSpace(space);
    expect((await k.file(mallory, space, FILE)).status).toBe(404);
  });

  it.each([
    ['an ordinary text', 'a NUL byte'],
    ['the text \\u0000', 'a NUL byte is \\u0000'],
    ['half a surrogate pair', 'cut \ud83d here'],
    ['the other half', 'cut \ude00'],
    ['the text \\ud83d', 'an escape is \\ud83d'],
  ])('embedded by name in a page with a property that holds %s: closed', async (_name, note) => {
    const { space, id } = await setUp();
    await k.ok(owner, 'PUT', `/api/pages/${id}/properties`, { properties: { note } });
    await write(id, '# Plan\n\n![[chart.png]]\n');
    expect((await k.file(mallory, space, FILE)).status).toBe(404);
  });

  it('embedded by name in a file whose front matter holds half a surrogate pair, in a key or a value: closed', async () => {
    const { space, id } = await setUp();
    for (const line of ['note: "\\ud800"', '"\\udc00": x']) {
      await k.arrive(space, 'plan/named.md', `---\n${line}\n---\n# Named\n\n![[chart.png]]\n`);
      expect.soft((await k.file(mallory, space, FILE)).status, line).toBe(404);
      await k.query('DELETE FROM page_files WHERE space_slug = $1', [space]);
      await fs.rm(path.join(storage.getSpaceDir(space), 'plan/named.md'));
      await storage.scanSpace(space);
    }
    const emoji = 'whole \u{1f600}';
    await k.ok(owner, 'PUT', `/api/pages/${id}/properties`, { properties: { note: emoji } });
    expect(await k.query("SELECT frontmatter->>'note' AS note FROM pages_index WHERE id = $1", [id])).toEqual([{ note: emoji }]);
  });

  it.each([false, true])('named only in a code block: closed (page unreadable at the first request: %s)', async (unreadable) => {
    const { space, id } = await setUp();
    await write(id, `# Plan\n\n\`\`\`\n/files/${space}/${FILE}\n\`\`\`\n`);
    const abs = (await storage.requireEntry(id)).absPath;
    if (unreadable) {
      // stat still answers, as it does when a read fails for want of descriptors or on an I/O error.
      await fs.chmod(abs, 0o000);
      try {
        if (await fs.readFile(abs).then(() => true, () => false)) throw new Error('this test cannot run as root');
        expect.soft((await k.file(mallory, space, FILE)).status).not.toBe(200);
      } finally {
        await fs.chmod(abs, 0o644);
      }
    }
    expect.soft((await k.file(mallory, space, FILE)).status).toBe(404);
  });

  it.each([
    ['leads out of the space', os.tmpdir()],
    ['leads to itself', 'broken.md'],
  ])('a page file that became a link that %s names nothing, and does not stop the files of other pages', async (_name, target) => {
    const { space, id } = await setUp();
    const text = `\`\`\`\n/files/${space}/${FILE}\n\`\`\`\n`;
    await write(id, `# Plan\n\n${text}`);
    await k.arrive(space, 'broken.md', '# Broken\n');
    await k.arrive(space, 'shows.md', `# Shows\n\n${text}`);
    const abs = path.join(storage.getSpaceDir(space), 'broken.md');
    const outside = path.join(target, `folio-outside-${process.pid}.md`);
    if (target !== 'broken.md') await fs.writeFile(outside, '# Outside\n');
    await fs.rm(abs);
    await fs.symlink(target === 'broken.md' ? target : outside, abs);
    try {
      expect((await k.file(mallory, space, FILE)).status).toBe(200);
    } finally {
      await fs.rm(outside, { force: true });
    }
  });

  it('named only in a code block: closed while the page cannot be found on the disk for another reason than its absence', async () => {
    const { space, id } = await setUp();
    const { id: below } = await k.page(owner, space, 'Below', { parentPath: 'plan' });
    await write(below, `# Below\n\n\`\`\`\n/files/${space}/${FILE}\n\`\`\`\n`);
    const folder = path.dirname((await storage.requireEntry(below)).absPath);
    expect(path.basename(folder)).toBe((await storage.requireEntry(id)).relPath.replace('.md', ''));
    await fs.chmod(folder, 0o000);
    try {
      expect((await k.file(mallory, space, FILE)).status).not.toBe(200);
    } finally {
      await fs.chmod(folder, 0o755);
    }
  });
});
