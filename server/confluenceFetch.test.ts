import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import * as authStore from './auth/store.js';
import * as storage from './storage.js';
import { getJob, resolveOrCreateTargetSpace, startImportJob } from './confluenceImport.js';
import { fetchWhiteboard, parseWhiteboardUrl } from './confluenceWhiteboard.js';

interface Site {
  host: string;
  /** `<path> <Authorization or "-">` of every request. */
  seen: string[];
  server: http.Server;
}

function startSite(answer: (path: string, res: http.ServerResponse) => void): Promise<Site> {
  return new Promise((resolve) => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      const { pathname } = new URL(req.url ?? '/', 'http://internal');
      seen.push(`${pathname} ${req.headers.authorization ?? '-'}`);
      answer(pathname, res);
    });
    server.listen(0, '127.0.0.1', () => resolve({ host: `127.0.0.1:${(server.address() as AddressInfo).port}`, seen, server }));
  });
}

describe('where the Confluence import connects, and what it sends there', () => {
  let teardownSchema: () => Promise<void>;
  let user: Awaited<ReturnType<typeof authStore.createUser>>;
  let wiki: Site;
  let media: Site;
  let internal: Site;
  let slug: string;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    user = await authStore.createUser({ email: 'importer@conffetch-test.local', name: 'Importer', passwordHash: 'x', isAdmin: false });
  });
  afterAll(async () => {
    await teardownSchema();
  });

  beforeEach(async () => {
    media = await startSite((_path, res) => res.end('media bytes'));
    internal = await startSite((_path, res) => res.end('internal marker'));
    const downloads: Record<string, string> = {
      'direct.png': '/download/direct.png',
      'signed.png': '/download/signed.png',
      'elsewhere.png': `http://${media.host}/elsewhere.png`,
      'hop.png': '/download/hop.png',
      'inside.png': `http://${internal.host}/inside.png`,
    };
    wiki = await startSite((path, res) => {
      if (path === '/wiki/download/signed.png') return res.writeHead(302, { location: `http://${media.host}/signed.png` }).end();
      if (path === '/wiki/download/hop.png') return res.writeHead(302, { location: `http://${internal.host}/hop.png` }).end();
      if (path === '/wiki/download/direct.png') return res.end('direct bytes');
      if (path.endsWith('/child/page')) return res.end(JSON.stringify({ results: [], size: 0 }));
      if (path.endsWith('/child/attachment')) {
        return res.end(JSON.stringify({ results: Object.entries(downloads).map(([title, download]) => ({ title, metadata: { mediaType: 'image/png' }, _links: { download } })) }));
      }
      const images = Object.keys(downloads).map((name) => `<p><img src="/wiki/download/attachments/42/${name}" alt="${name}"></p>`).join('');
      return res.end(JSON.stringify({ id: '42', title: 'Pictures', body: { export_view: { value: images } } }));
    });
    slug = (await resolveOrCreateTargetSpace(`Fetch ${Date.now()}`, user.id)).slug;
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const site of [wiki, media, internal]) await new Promise((r) => site.server.close(r));
    await deleteTestSpace(slug);
  });

  async function runImport() {
    const job = startImportJob(
      { pageUrl: `http://${wiki.host}/wiki/spaces/ENG/pages/42/Pictures`, auth: { kind: 'pat', token: 'conf-token' }, targetPath: '', includeChildren: false, targetSpace: slug },
      user.id,
      { name: user.name, email: user.email },
    );
    await vi.waitFor(() => expect(['done', 'error']).toContain(getJob(job.id)?.status), 15_000);
    return getJob(job.id)!;
  }

  it('does not connect to a private or loopback address, and names the setting that allows it', async () => {
    vi.stubEnv('FOLIO_CONFLUENCE_PRIVATE_HOSTS', '');
    const job = await runImport();
    expect(job.status).toBe('error');
    expect(job.error).toContain('FOLIO_CONFLUENCE_PRIVATE_HOSTS');
    await expect(fetchWhiteboard(parseWhiteboardUrl(`http://${wiki.host}/wiki/whiteboard/7`)!, 'Basic x')).rejects.toThrow('FOLIO_CONFLUENCE_PRIVATE_HOSTS');
    expect(wiki.seen).toEqual([]);
  }, 20_000);

  it('keeps the credential on the Confluence origin and checks every hop', async () => {
    vi.stubEnv('FOLIO_CONFLUENCE_PRIVATE_HOSTS', `${wiki.host}, ${media.host}`);
    const job = await runImport();
    expect(job.status).toBe('done');
    expect(wiki.seen.every((line) => line.endsWith(' Bearer conf-token'))).toBe(true);
    expect(media.seen.sort()).toEqual(['/elsewhere.png -', '/signed.png -']);
    expect(internal.seen).toEqual([]);

    const page = await storage.readFreshDocBody((await storage.resolve(slug, '')).id);
    for (const name of ['direct.png', 'signed.png', 'elsewhere.png']) expect(page).toMatch(new RegExp(`!\\[${name}\\]\\(/a/`));
    for (const name of ['hop.png', 'inside.png']) expect(page).not.toMatch(new RegExp(`!\\[${name}\\]\\(/a/`));
  }, 20_000);

  it('never connects to a link-local address, listed or not', async () => {
    vi.stubEnv('FOLIO_CONFLUENCE_PRIVATE_HOSTS', '169.254.169.254');
    const { confluenceFetch } = await import('./confluenceFetch.js');
    await expect(confluenceFetch('http://169.254.169.254/wiki', { base: 'http://169.254.169.254/wiki', authHeader: 'x', timeoutMs: 1000 })).rejects.toThrow(/link-local/);
  });

  it('sees through other spellings of a local address', async () => {
    vi.stubEnv('FOLIO_CONFLUENCE_PRIVATE_HOSTS', '');
    const { confluenceFetch } = await import('./confluenceFetch.js');
    const port = wiki.host.split(':')[1];
    for (const host of ['localhost', '2130706433', '0x7f.1', '127.1', '0.0.0.0', '[::1]', '[::ffff:127.0.0.1]', '[::127.0.0.1]']) {
      const url = `http://${host}:${port}/wiki`;
      await expect(confluenceFetch(url, { base: url, authHeader: 'x', timeoutMs: 2000 }), host).rejects.toThrow('FOLIO_CONFLUENCE_PRIVATE_HOSTS');
    }
    expect(wiki.seen).toEqual([]);
  });
});
