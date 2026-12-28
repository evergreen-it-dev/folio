/**
 * Text that reaches a YAML parser must cost about what its size suggests. The work runs on the event loop of the only
 * server process, so while it lasts nobody is served; a few hundred bytes must not become millions of nodes either.
 *
 * js-yaml gives every alias (`*name`) the same object as its anchor, so a document of nested aliases is small when it
 * is parsed and grows by the length of the lists at every level when something walks, copies or prints it.
 */
import JSZip from 'jszip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SpaceRole } from '../shared/contracts.js';
import { SESSION_COOKIE_NAME } from './auth/session.js';
import * as authStore from './auth/store.js';
import { query } from './db/pool.js';
import { setUpTestSchema } from './db/testSchema.js';
import { seoFieldsFromMarkdown } from './publicSiteMeta.js';
import { startServerProcess, type Answer, type ServerProcess } from './serverStallKit.js';
import { startGitHttpServer, type GitHttpServer } from './testGitHttp.js';

const ten = (item: string) => Array(10).fill(item).join(',');
/** A YAML value of about 45 bytes a level, and ten to the power of `levels` items when every alias is written out. */
const aliasTree = (levels: number) =>
  `[&a1 [${ten('1')}]${Array.from({ length: levels - 1 }, (_, i) => `,&a${i + 2} [${ten(`*a${i + 1}`)}]`).join('')}]`;
/** As many bytes as aliasTree(levels), without an alias. */
const flatList = (levels: number) => `[${Array(Math.floor(aliasTree(levels).length / 2)).fill('1').join(',')}]`;
const filterTree = (levels: number) =>
  `{and: [&a1 {and: [${ten("'1 == 1'")}]}${Array.from({ length: levels - 1 }, (_, i) => `,&a${i + 2} {and: [${ten(`*a${i + 1}`)}]}`).join('')}]}`;

/** Ordinary requests of these sizes hold the event loop for a few milliseconds; the failures here take most of a second or more. */
const MAX_STALL_MS = 250;

describe('YAML in pages, tables, forms, bases and artifacts', () => {
  let teardownSchema: (() => Promise<void>) | undefined;
  let server: ServerProcess;
  let remote: GitHttpServer;
  const cookies = {} as Record<SpaceRole | 'outsider', string>;
  let space: string;
  let repos = 0;

  const send = (who: keyof typeof cookies, method: string, url: string, body?: unknown) =>
    server.request(method, url, { cookie: cookies[who], ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body === undefined ? undefined : JSON.stringify(body));
  async function ok<T>(answer: Promise<Answer>): Promise<T> {
    const { status, text } = await answer;
    if (status >= 300) throw new Error(`${status} ${text.slice(0, 500)}`);
    return JSON.parse(text) as T;
  }
  const newPage = async (body: Record<string, unknown>) => (await ok<{ id: string }>(send('editor', 'POST', '/api/pages', { space, parentPath: '', ...body }))).id;
  /** What a signed-in person with no role anywhere does: connect a repository of their own. */
  async function connectRepo(files: Record<string, string>): Promise<Answer> {
    const name = `notes-${++repos}`;
    const repoUrl = await remote.createSeededRepo(name, files);
    return send('outsider', 'POST', '/api/spaces', { name: `${name} ${Date.now()}`, repoUrl, branch: 'main' });
  }
  /** `status`: of the control. The answer under test may accept or refuse the text, but not fail. */
  function expectServed(status: number, control: Answer, answer: Answer): void {
    expect(control.status, control.text.slice(0, 500)).toBe(status);
    expect(answer.status, answer.text.slice(0, 500)).toBeLessThan(500);
    const limit = Math.max(MAX_STALL_MS, 3 * control.stalledMs);
    expect(answer.stalledMs, `nobody was served for ${answer.stalledMs.toFixed(0)} ms (control of the same size: ${control.stalledMs.toFixed(0)} ms)`).toBeLessThan(limit);
  }

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    server = await startServerProcess();
    remote = await startGitHttpServer();
    const ids = {} as Record<keyof typeof cookies, string>;
    for (const who of ['admin', 'editor', 'viewer', 'outsider'] as const) {
      const user = await authStore.createUser({ email: `yaml-${who}-${Date.now()}@example.com`, name: who, passwordHash: 'x', isAdmin: false });
      ids[who] = user.id;
      cookies[who] = `${SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}`;
    }
    space = (await ok<{ slug: string }>(send('admin', 'POST', '/api/spaces', { name: `Yaml cost ${Date.now()}` }))).slug;
    await authStore.setMembership(space, ids.editor, 'editor');
    await authStore.setMembership(space, ids.viewer, 'viewer');
  }, 120_000);

  afterAll(async () => {
    await server?.stop();
    await remote?.close();
    await teardownSchema?.();
  }, 60_000);

  it('saves a page whose front matter block holds many blank lines without a stall', async () => {
    const id = await newPage({ title: 'Blank lines' });
    const text = (blank: string) => ({ markdown: `---\n${blank}icon: x\n---\n# Blank lines\n` });
    expect((await send('viewer', 'PUT', `/api/pages/${id}`, text('\n'))).status).toBe(403);
    // The same blank lines below the block: what they cost as ordinary text.
    const control = await send('editor', 'PUT', `/api/pages/${id}`, { markdown: `${text('').markdown}${'\n'.repeat(60_000)}end\n` });
    const answer = await send('editor', 'PUT', `/api/pages/${id}`, text('\n'.repeat(60_000)));
    expectServed(200, control, answer);
  }, 120_000);

  it('answers a refused save with a very long number in base 60 without a stall', async () => {
    const id = await newPage({ title: 'Numbers' });
    const save = (value: string) => send('editor', 'PUT', `/api/pages/${id}`, { markdown: `---\na: ${value}\n---\n# Numbers\n`, baseRevision: 'stale' });
    const control = await save(`x${':30'.repeat(200_000)}`);
    const answer = await save(`1${':30'.repeat(200_000)}`);
    expectServed(409, control, answer);
  }, 120_000);

  it('keeps the index row of a small repository file small when its front matter nests aliases', async () => {
    const file = (value: string) => ({ 'notes.md': `---\nmeta: ${value}\n---\n# Notes\n` });
    const indexed = async (files: Record<string, string>) => {
      const { slug } = await ok<{ slug: string }>(connectRepo(files));
      const rows = await query<{ size: number }>("SELECT length(frontmatter::text) AS size FROM pages_index WHERE space_slug = $1 AND path = 'notes.md'", [slug]);
      return rows[0].size;
    };
    // 100,000 items: enough to see the growth, small enough for PostgreSQL. Ten times more per 45 bytes added.
    expect(await indexed(file(flatList(5))), 'control: characters of a list of the same size').toBeLessThan(10_000);
    expect(await indexed(file(aliasTree(5))), 'characters of the index row of a file of less than 400 bytes').toBeLessThan(10_000);
  }, 120_000);

  it('saves a page of a connected repository with a long run of spaces inside a front matter key without a stall', async () => {
    const save = async (line: string) => {
      const { slug } = await ok<{ slug: string }>(connectRepo({ 'notes.md': `---\n${line}\n---\n# Notes\n` }));
      const [page] = await query<{ id: string }>("SELECT id FROM pages_index WHERE space_slug = $1 AND path = 'notes.md'", [slug]);
      return send('outsider', 'PUT', `/api/pages/${page.id}`, { markdown: '# Notes\n\nOne more line.\n' });
    };
    const control = await save(`ab: ${'x'.repeat(60_000)}`);
    const answer = await save(`a${' '.repeat(60_000)}b: 1`);
    expectServed(200, control, answer);
  }, 120_000);

  it('does not keep the text of submitted pages in memory', async () => {
    const id = await newPage({ title: 'Kept text' });
    const filler = 'x'.repeat(900_000);
    // Refused with 409, so nothing is stored: what stays is only what the parser kept.
    const submit = async (text: (i: number) => string) => {
      const before = await server.retainedBytes();
      for (let i = 0; i < 40; i++) {
        const { status } = await send('editor', 'PUT', `/api/pages/${id}`, { markdown: text(i), baseRevision: 'stale' });
        expect(status).toBe(409);
      }
      return ((await server.retainedBytes()) - before) / 1e6;
    };
    const control = await submit((i) => `${i}\n${filler}`);
    const kept = await submit((i) => `---\nicon: x\n---\n${i}\n${filler}`);
    expect(control, 'MB kept after 36 MB of text without a front matter block').toBeLessThan(15);
    expect(kept, 'MB kept after 36 MB of text with a front matter block').toBeLessThan(15);
  }, 120_000);

  it('publishes an artifact whose manifest nests aliases without a stall', async () => {
    const publish = async (who: keyof typeof cookies, value: string, end = '') => {
      const zip = new JSZip();
      zip.file('index.html', '<!doctype html><title>Chart</title>');
      zip.file('artifact.yaml', `folio: artifact\nversion: 1\ntype: html\nmeta: ${value}\n${end}`);
      const form = new FormData();
      form.set('file', new Blob([await zip.generateAsync({ type: 'arraybuffer' })]), 'chart.zip');
      const encoded = new Response(form);
      const bytes = new Uint8Array(await encoded.arrayBuffer());
      return server.request('POST', `/api/spaces/${space}/artifacts`, { cookie: cookies[who], 'content-type': encoded.headers.get('content-type')! }, bytes);
    };
    expect((await publish('viewer', '1')).status).toBe(403);
    expect((await publish('editor', '1')).status).toBe(201);
    // The NUL is refused after the walk over the properties, so the expanded value never reaches PostgreSQL.
    const control = await publish('editor', flatList(7), 'end: "\\0"\n');
    const answer = await publish('editor', aliasTree(7), 'end: "\\0"\n');
    expectServed(400, control, answer);
  }, 120_000);

  it('refuses a form file with an unexpected version without printing the expanded value', async () => {
    const table = await newPage({ title: 'Requests', kind: 'table', columns: [{ id: 'topic', name: 'Topic', type: 'text' }] });
    const { id } = await ok<{ id: string }>(send('editor', 'POST', `/api/pages/${table}/create-form`));
    const { markdown } = await ok<{ markdown: string }>(send('editor', 'GET', `/api/pages/${id}`));
    const withVersion = (value: string) => ({ markdown: markdown.replace('version: 1', `version: ${value}`) });
    expect((await send('viewer', 'PUT', `/api/pages/${id}`, withVersion('2'))).status).toBe(403);
    const control = await send('editor', 'PUT', `/api/pages/${id}`, withVersion('2'));
    expect([control.status, control.text]).toEqual([400, expect.stringContaining('Unsupported form format version')]);
    const answer = await send('editor', 'PUT', `/api/pages/${id}`, withVersion(aliasTree(6)));
    expect(answer.status).toBe(400);
    expect(answer.text.length, 'characters in the answer to a form of less than 1 KB').toBeLessThan(10_000);
  }, 120_000);

  /** The first column has the default under test; the second, a default that PostgreSQL cannot store. */
  const tableYaml = (columnDefault: string, rows: string, columns = 2) =>
    [
      'meta: {id: t, version: 1, rowIds: column}',
      'columns:',
      `  - {id: c1, name: Topic, type: text, default: ${columnDefault}}`,
      ...Array.from({ length: columns - 1 }, (_, i) => `  - {id: c${i + 2}, name: Note ${i + 2}, type: text, default: "\\0"}`),
      'views: []',
      `rows: ${rows}`,
    ].join('\n');

  it('imports a table whose column default nests aliases without a stall', async () => {
    const id = await newPage({ title: 'Defaults', kind: 'table' });
    const load = (who: keyof typeof cookies, value: string) => send(who, 'POST', `/api/tables/${id}/import`, { format: 'yaml', mode: 'replace', data: tableYaml(value, '[]') });
    expect((await load('viewer', '1')).status).toBe(403);
    // As above: the NUL in the second column is refused after the walk over the first, and nothing is stored.
    const control = await load('editor', flatList(7));
    const answer = await load('editor', aliasTree(7));
    expectServed(400, control, answer);
  }, 120_000);

  it('refuses a table import with too many columns whose rows all alias one row without a stall', async () => {
    const id = await newPage({ title: 'Rows', kind: 'table' });
    // Every row is the first one, whose ten cells are one list. 81 columns are over the limit, so the import is refused either way.
    const rows = (items: number) =>
      `[&r {id: r1, values: {c1: &l [${Array(items).fill('a').join(',')}]${Array.from({ length: 9 }, (_, i) => `, k${i}: *l`).join('')}}}${',*r'.repeat(1_999)}]`;
    const load = (who: keyof typeof cookies, data: string) => send(who, 'POST', `/api/tables/${id}/import`, { format: 'yaml', mode: 'append', data: tableYaml('1', data, 81) });
    expect((await load('viewer', '[]')).status).toBe(403);
    const control = await load('editor', rows(1));
    const answer = await load('editor', rows(1_500));
    expectServed(400, control, answer);
  }, 120_000);

  it('previews a base whose filter nests aliases without a stall', async () => {
    const preview = (who: keyof typeof cookies, filter: string) => send(who, 'POST', `/api/spaces/${space}/base/preview`, { source: `filters: ${filter}\nviews: [{type: table, name: All}]\n` });
    expect((await preview('outsider', "'1 == 1'")).status).toBe(404);
    const control = await preview('viewer', `{and: [${Array(100).fill("'1 == 1'").join(',')}]}`);
    const answer = await preview('viewer', filterTree(6));
    expectServed(200, control, answer);
  }, 120_000);
});

/** Read for every anonymous visitor of a published page whose file has changed. */
describe('SEO fields of a published page', () => {
  it('reads simple aliases, and none of a block whose aliases stand for too much data', () => {
    expect(seoFieldsFromMarkdown('---\nname: &name Guide\ntitle: *name\nunlisted: true\n---\n')).toMatchObject({ title: 'Guide', unlisted: true });
    expect(seoFieldsFromMarkdown(`---\ntitle: Guide\nmeta: ${aliasTree(6)}\n---\n`)).toEqual({ unlisted: false });
  });
});
