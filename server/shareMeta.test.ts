import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import * as storage from './storage.js';
import * as authStore from './auth/store.js';
import * as shares from './shares.js';
import { excerptFromMarkdown, renderShareIndexHtml } from './shareMeta.js';
import { registerLinkPreviewImageRoute } from './linkPreviewImage.js';

/**
 * OWNER ASK 22.09.2026 (SEO extension screenshots): per-page Open Graph meta
 * for share links, injected server-side into the SPA's index.html — see
 * server/index.ts's setNotFoundHandler and server/shareMeta.ts. Kept to
 * exactly three tests per the owner's "a minimum of tests" rule: a happy path,
 * the escaping case that matters most (this is user content landing in an
 * HTML attribute), and the fail-safe for a bad token.
 */
const STUB_INDEX_HTML = `<!doctype html>
<html lang="uk">
  <head>
    <meta charset="utf-8" />
    <meta name="description" content="Folio — a git-native wiki." />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="Folio" />
    <meta property="og:title" content="Folio" />
    <meta property="og:description" content="Folio — a git-native wiki." />
    <meta name="twitter:card" content="summary" />
    <title>Folio</title>
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`;

describe('shareMeta.ts — per-share-link Open Graph injection (real PG)', () => {
  let teardownSchema: () => Promise<void>;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
  });
  afterAll(async () => {
    await teardownSchema();
  });

  it('dollar signs in a title or an address are written as they are, not read as a replacement pattern', async () => {
    const user = await authStore.createUser({ email: 'meta-dollar@share-test.local', name: 'Meta', passwordHash: 'x', isAdmin: false });
    const space = await storage.createSpace(`Share Meta Dollar ${Date.now()}`, user.id);
    const title = '$`'.repeat(40);
    const board = await storage.createPage({ space: space.slug, parentPath: '', title, kind: 'board' });
    const token = (await shares.createShareLink(board.id, user.id, 'view', 'http://fallback.test')).url.split('/share/')[1];
    const stub = STUB_INDEX_HTML.replace('</head>', () => '<meta property="og:url" content="" />\n</head>');
    const html = await renderShareIndexHtml(stub, `/share/${token}`, `http://fallback.test/share/${token}?$\``);
    expect(html).toContain(`<title>${title} · Folio</title>`);
    expect(html).toContain(`<meta property="og:url" content="http://fallback.test/share/${token}?$\`" />`);
    expect(html.length).toBeLessThan(5_000);
    await deleteTestSpace(space.slug);
  });

  it('a valid share token yields the page\'s title/description in the injected meta', async () => {
    const user = await authStore.createUser({ email: 'meta-happy@share-test.local', name: 'Meta', passwordHash: 'x', isAdmin: false });
    const space = await storage.createSpace(`Share Meta Happy ${Date.now()}`, user.id);
    const page = await storage.createPage({ space: space.slug, parentPath: '', title: 'Q3 Roadmap', kind: 'doc' });
    await storage.writeDocBody(page.id, '# Q3 Roadmap\n\n| | |\n|---|---|\n| **Status** | In review |\n| **Owner** | Product team |\n\nWe are shipping **per-page previews** for share links this quarter, see [the plan](https://example.com).');

    const link = await shares.createShareLink(page.id, user.id, 'view', 'http://fallback.test');
    const token = link.url.split('/share/')[1];

    const html = await renderShareIndexHtml(STUB_INDEX_HTML, `/share/${token}`, `http://fallback.test/share/${token}`);

    expect(html).toContain('<title>Q3 Roadmap · Folio</title>');
    expect(html).toContain('<meta property="og:title" content="Q3 Roadmap" />');
    expect(html).toContain('content="Status: In review · Owner: Product team We are shipping');
    expect(html).not.toContain('|---|---|');
    expect(html).toContain('We are shipping per-page previews for share links this quarter, see the plan.');
    expect(html).toContain(`<meta property="og:url" content="http://fallback.test/share/${token}" />`);
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image" />');
    expect(html).toContain('/api/link-preview/image.png?');

    const app = Fastify();
    registerLinkPreviewImageRoute(app);
    try {
      const image = `/api/link-preview/image.png?page=${page.id}`;
      expect((await app.inject(image)).statusCode).toBe(404);
      const accessible = await app.inject(`${image}&share=${token}`);
      expect(accessible.statusCode).toBe(200);
      expect(accessible.headers['content-type']).toBe('image/png');
      expect(accessible.rawPayload.readUInt32BE(16)).toBe(720);
      expect((await app.inject(`${image}&share=wrong-token`)).statusCode).toBe(404);
      const board = await storage.createPage({ space: space.slug, parentPath: '', title: 'Diagram', kind: 'board' });
      await storage.writeBoardSvg(board.id, '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100" viewBox="-10 0 400 100"><rect width="150" height="95" fill="blue"/></svg>');
      const boardLink = await shares.createShareLink(board.id, user.id, 'view', 'http://fallback.test');
      const boardToken = boardLink.url.split('/share/')[1];
      const diagram = await app.inject(`/api/link-preview/image.png?page=${board.id}&share=${boardToken}`);
      expect(diagram.statusCode).toBe(200);
      expect(diagram.rawPayload.readUInt32BE(20)).toBe(405);
      expect((await app.inject(`/api/link-preview/image.png?page=${board.id}&share=${token}`)).statusCode).toBe(404);
    } finally {
      await app.close();
    }

    const entry = await storage.requireEntry(page.id);
    await storage.setDocIconCover(entry, undefined, 'https://cdn.example.test/roadmap.png', entry.body ?? '');
    const withCover = await renderShareIndexHtml(STUB_INDEX_HTML, `/share/${token}`, link.url);
    expect(withCover).toContain('<meta property="og:image" content="https://cdn.example.test/roadmap.png" />');
    expect(withCover).not.toContain('/api/link-preview/image.png?');

    await deleteTestSpace(space.slug);
  });

  it('a title containing "><script> is escaped and cannot break out of the attribute', async () => {
    const user = await authStore.createUser({ email: 'meta-xss@share-test.local', name: 'Meta XSS', passwordHash: 'x', isAdmin: false });
    const space = await storage.createSpace(`Share Meta XSS ${Date.now()}`, user.id);
    const evilTitle = `"><script>alert(1)</script>`;
    const page = await storage.createPage({ space: space.slug, parentPath: '', title: evilTitle, kind: 'doc' });
    // storage's own title derivation reads the doc's H1 (extractH1) and falls
    // back to a filename-derived slug when there isn't one — the H1 must
    // carry the raw evil title through unslugified for this test to exercise
    // what it says it does.
    await storage.writeDocBody(page.id, `# ${evilTitle}\n\nharmless body text`);

    const link = await shares.createShareLink(page.id, user.id, 'view', 'http://fallback.test');
    const token = link.url.split('/share/')[1];

    const html = await renderShareIndexHtml(STUB_INDEX_HTML, `/share/${token}`, `http://fallback.test/share/${token}`);

    // The raw payload must never appear verbatim — that would break out of
    // the attribute (or the <title> text node) and inject a live <script>.
    expect(html).not.toContain(`"><script>alert(1)</script>`);
    expect(html).not.toContain('<script>alert(1)</script>');
    // The escaped form must be present, inside the og:title attribute...
    expect(html).toContain('<meta property="og:title" content="&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;" />');
    // ...and inside <title>, where a raw `<` would have closed the tag early.
    expect(html).toContain('<title>&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt; · Folio</title>');

    await deleteTestSpace(space.slug);
  });

  it('an unknown token serves the unmodified index.html', async () => {
    const html = await renderShareIndexHtml(STUB_INDEX_HTML, '/share/not-a-real-token', 'http://fallback.test/share/not-a-real-token');
    expect(html).toBe(STUB_INDEX_HTML);
  });
});

describe('excerptFromMarkdown', () => {
  it.each(['[', '![', '\n', '\n '])('takes linear time on a cell or description that repeats %j', (unit) => {
    const start = performance.now();
    excerptFromMarkdown(unit.repeat(Math.ceil(90_000 / unit.length)));
    expect(performance.now() - start).toBeLessThan(1_000);
  }, 120_000);

  it('front matter longer than what is read of the text stays out', () => {
    expect(excerptFromMarkdown(`---\nnote: ${'x'.repeat(10_000)}\n---\nHello **there**.`)).toBe('Hello there.');
  });
});
