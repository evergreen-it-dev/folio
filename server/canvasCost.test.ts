/**
 * What one Obsidian canvas may cost the server. The file comes from the repository of a space, and reading, converting
 * and exporting it run on the event loop, so the work has to stay in proportion to the file, which is capped at 8 MB,
 * 5,000 cards and 10,000 connections.
 *
 * Real server process with a 512 MB heap, and a real Git repository over HTTP. An ordinary account creates the space from
 * a repository it controls; a viewer with a read-only token, or a visitor with a view link, reads the page.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SESSION_COOKIE_NAME } from './auth/session.js';
import { canvasOutline, groupMembership, readCanvasJson } from '../shared/canvas/index.js';
import * as authStore from './auth/store.js';
import { convertCanvasDocument } from './canvasToBoard.js';
import { setUpTestSchema } from './db/testSchema.js';
import { serverProcess } from './serverProcessKit.js';
import { startGitHttpServer, type GitHttpServer } from './testGitHttp.js';

const ANSWER_WITHIN_MS = 5_000;
/** Creating a space clones, scans and commits: more than one request's work. */
const CREATED_WITHIN_MS = 12_000;

type Item = Record<string, unknown>;
const card = (extra: Item): Item => ({ id: 'card', type: 'text', text: 'Hello', x: 0, y: 0, width: 300, height: 200, ...extra });
const group = (i: number, inset = 0): Item => ({ id: `g${i}`, type: 'group', x: inset, y: inset, width: 9000 - 2 * inset, height: 9000 - 2 * inset });

function canvas(nodes: Item[], edges: Item[] = []) {
  const parsed = readCanvasJson({ nodes, edges });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.document;
}

/** Fails when `work` takes a second: each of these takes many times that when it is quadratic. */
function inTime<T>(work: () => T): T {
  const started = performance.now();
  const result = work();
  expect(performance.now() - started).toBeLessThan(1_000);
  return result;
}

describe('work on a canvas grows with the file', () => {
  const labels = (nodes: Item[]) =>
    convertCanvasDocument({ space: 'plans', document: canvas(nodes), files: {}, baseUrl: 'https://example.com', pictures: new Map() })
      .scene.elements.filter((e) => e.type === 'text')
      .map((e) => e.text);

  it('keeps the Markdown of a very long card, and of the cards after a very long canvas, as it is written', () => {
    const wide = { width: 1e6, height: 1e6 };
    expect(labels([card({ ...wide, text: `**bold** ${'a'.repeat(3_000)}` })])[0]).toMatch(/^bold a+$/);
    expect(labels([card({ ...wide, text: `**bold** ${'a'.repeat(5_000)}` })])[0]).toMatch(/^\*\*bold\*\* a+$/);
    const many = labels(Array.from({ length: 40 }, (_, i) => card({ ...wide, id: `c${i}`, text: `**bold** ${'a'.repeat(3_000)}` })));
    expect(many[0]).toMatch(/^bold/);
    expect(many[39]).toMatch(/^\*\*bold/);
  });

  it('nests groups with the same box in the order of the file', () => {
    expect([...groupMembership(canvas([card({ x: 10, y: 10 }), group(0), group(1), group(2)]))]).toEqual([['card', 'g0'], ['g1', 'g0'], ['g2', 'g0']]);
    inTime(() => groupMembership(canvas(Array.from({ length: 3_000 }, (_, i) => group(i)))));
  });

  it('numbers repeated connection ids past the ones that are taken', () => {
    const ids = ['e', 'e-3', 'e', 'e', 'e-3', 'e'];
    expect(canvas([card({})], ids.map((id) => ({ id, fromNode: 'card', toNode: 'card' }))).edges.map((e) => e.id)).toEqual(['e', 'e-3', 'e-2', 'e-4', 'e-3-2', 'e-5']);
  });

  it('prints the outline of a card with very many lines, at a limited indent', () => {
    const outline = canvasOutline('Plan', canvas([...Array.from({ length: 50 }, (_, i) => group(i, i)), card({ x: 4000, y: 4000, text: `x${'\n'.repeat(200_000)}y` })]), {});
    expect(outline).toContain(`\n${' '.repeat(16)}- [text card]`);
    expect(outline).toContain(`\n${' '.repeat(18)}> y`);
    expect(outline).toContain('\n      - [group g3]');
  });

  it('names a card on each of its connections without repeating all of it', () => {
    const edges = Array.from({ length: 5_000 }, (_, i) => ({ id: `e${i}`, fromNode: 'card', toNode: 'link' }));
    const link = { id: 'link', type: 'link', url: `https://example.com/${'a'.repeat(100_000)}`, x: 0, y: 0, width: 300, height: 200 };
    const outline = inTime(() => canvasOutline('Plan', canvas([card({ text: 'Hello '.repeat(20_000) }), link], edges), {}));
    expect(outline.length).toBeLessThan(2_000_000);
    expect(outline).toContain('- card ("Hello Hello');
  });
});

describe('one canvas file cannot hold or end the server', () => {
  let teardownSchema: (() => Promise<void>) | undefined;
  let server: Awaited<ReturnType<typeof serverProcess>> | undefined;
  let git: GitHttpServer | undefined;
  let owner: Record<string, string>;
  let viewerId: string;
  let viewer: Record<string, string>;
  let repos = 0;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const user = async (name: string) => (await authStore.createUser({ email: `canvas-cost-${name}-${Date.now()}@example.com`, name, passwordHash: 'x', isAdmin: false })).id;
    owner = { cookie: `${SESSION_COOKIE_NAME}=${(await authStore.createSession(await user('owner'))).token}` };
    viewerId = await user('viewer');
    viewer = { authorization: `Bearer ${(await authStore.createApiToken(viewerId, 'reads', ['read'])).token}` };
    git = await startGitHttpServer();
    server = await serverProcess({ heapMb: 512 });
  }, 120_000);

  beforeEach(() => server!.ensure(), 90_000);

  afterAll(async () => {
    await server?.close();
    await git?.close();
    await teardownSchema?.();
  }, 60_000);

  /** A space made from a repository that holds this canvas: its page, as the viewer and as a visitor with a view link reach it. */
  async function canvasPage(nodes: Item[], edges: Item[] = []): Promise<{ api: string; link: string }> {
    const repoUrl = await git!.createSeededRepo(`canvas-${++repos}`, { 'Plan.canvas': JSON.stringify({ nodes, edges }) });
    const created = await server!.request('POST', '/api/spaces', owner, { name: `Plans ${repos}`, repoUrl }, CREATED_WITHIN_MS);
    expect(created.status, created.text).toBe(201);
    const space = JSON.parse(created.text).slug;
    await authStore.setMembership(space, viewerId, 'viewer');
    const id = /canvas-[0-9a-f]+/.exec((await server!.request('GET', `/api/spaces/${space}/tree`, viewer)).text)![0];
    const share = await server!.request('POST', `/api/pages/${id}/shares`, owner, { mode: 'view' });
    expect(share.status, share.text).toBe(201);
    return { api: `/api/pages/${id}`, link: JSON.parse(share.text).url.split('/').pop() };
  }

  const convert = (page: { api: string }) => server!.request('GET', `${page.api}/canvas/convert`, viewer, undefined, ANSWER_WITHIN_MS);
  const exportAsVisitor = (page: { link: string }) => server!.request('GET', `/share/${page.link}.md`, {}, undefined, ANSWER_WITHIN_MS);

  it('an ordinary canvas is read, exported and checked for conversion, and a viewer cannot change it', async () => {
    const page = await canvasPage([group(0), group(1, 10), card({ x: 50, y: 50 })], [{ id: 'e', fromNode: 'card', toNode: 'card' }, { id: 'e', fromNode: 'card', toNode: 'g1' }]);
    expect((await convert(page)).status).toBe(200);
    expect((await exportAsVisitor(page)).text).toContain('Hello');
    const read = JSON.parse((await server!.request('GET', `${page.api}/canvas`, viewer)).text);
    expect(read.document.edges.map((e: { id: string }) => e.id)).toEqual(['e', 'e-2']);
    expect((await server!.request('POST', `${page.api}/canvas/convert`, viewer, {})).status).toBe(403);
  }, 60_000);

  it('converting a canvas with one long text card does not parse the whole card in one go', async () => {
    const table = `| a | b |\n|---|---|\n${'| 1 | 2 |\n'.repeat(20_000)}`;
    await convert(await canvasPage([card({ text: table })]));
  }, 60_000);

  it('converting a canvas with a long text on a wide card wraps it in linear time', async () => {
    await convert(await canvasPage([card({ text: 'a '.repeat(30_000), width: 1e9 })]));
  }, 60_000);

  it.each([
    ['conversion, by a viewer', convert],
    ['Markdown export, by a visitor with a link', exportAsVisitor],
  ])('groups with the same box are nested without searching the card list for each pair: %s', async (_name, read) => {
    await read(await canvasPage(Array.from({ length: 5000 }, (_, i) => group(i))));
  }, 60_000);

  it('connections that repeat one id are renamed without trying every number again', async () => {
    const edges = (id: (i: number) => string) => Array.from({ length: 6000 }, (_, i) => ({ id: id(i), fromNode: 'card', toNode: 'card' }));
    await canvasPage([card({})], edges((i) => `${i}`.padStart(700, 'e'))); // as large, every id different
    await canvasPage([card({})], edges(() => 'e'.repeat(700)));
  }, 60_000);

  it('the outline of a deeply nested card does not repeat the whole indent on every line', async () => {
    const page = await canvasPage([...Array.from({ length: 1000 }, (_, i) => group(i, i)), card({ x: 4000, y: 4000, text: `x${'\n'.repeat(400_000)}` })]);
    expect((await exportAsVisitor(page)).status).toBe(200);
    expect((await server!.request('GET', '/healthz', {}, undefined, ANSWER_WITHIN_MS)).status).toBe(200);
  }, 60_000);
});
