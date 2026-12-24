/**
 * Changing part of a page over MCP: edit_page, and the `change` that edit_page
 * and update_page answer with. Real PG and files; the open page is a real room with a real
 * y-websocket client typing in it.
 */
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebsocketProvider } from 'y-websocket';
import WS from 'ws';
import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as pageAccess from './pageAccess.js';
import * as session from './auth/session.js';
import * as collab from './collab.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import * as gitSync from './gitSync.js';
import { buildFolioMcpServer, type McpActor } from './mcp.js';
import * as proposals from './proposals.js';
import * as storage from './storage.js';

type Answer = { isError: boolean; text: string; data: Record<string, any> };

const BODY = '# Runbook\n\nIntro.\n\n## Hosts\n\n| Host | Address |\n|---|---|\n| web | 192.0.2.1 (static) |\n\n## Tasks\n\n- check the logs\n\n### Weekly\n\nRestart.\n';

describe('edit_page and what a write changed (real PG)', () => {
  let teardown: () => Promise<void>;
  let httpServer: http.Server;
  let editor: User;
  let viewer: User;
  let space: string;
  let other: string;
  const clients: Client[] = [];
  const providers: WebsocketProvider[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    const stamp = Date.now();
    editor = await authStore.createUser({ email: `edit-page-${stamp}@test.local`, name: 'Editor', passwordHash: 'x', isAdmin: false });
    viewer = await authStore.createUser({ email: `edit-page-viewer-${stamp}@test.local`, name: 'Viewer', passwordHash: 'x', isAdmin: false });
    space = (await storage.createSpace(`Edit page ${stamp}`, null)).slug;
    other = (await storage.createSpace(`Edit page other ${stamp}`, null)).slug;
    for (const s of [space, other]) await authStore.setMembership(s, editor.id, 'editor');
    await authStore.setMembership(space, viewer.id, 'viewer');
    httpServer = http.createServer();
    collab.attachToServer(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  });
  afterEach(() => {
    for (const provider of providers.splice(0)) provider.destroy();
  });
  afterAll(async () => {
    for (const client of clients) await client.close();
    await collab.flushAll();
    await new Promise((resolve) => httpServer.close(resolve));
    await deleteTestSpace(space);
    await deleteTestSpace(other);
    await teardown();
  });

  async function connect(actor: Partial<McpActor> = {}): Promise<(name: string, args: Record<string, unknown>) => Promise<Answer>> {
    const server = buildFolioMcpServer({ user: editor, scopes: ['read', 'write'], tokenId: 'edit-page-token', ...actor });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    clients.push(client);
    return async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      return { isError: result.isError === true, text: (result.content as Array<{ text?: string }>)[0]?.text ?? '', data: (result.structuredContent ?? {}) as Record<string, any> };
    };
  }

  let pages = 0;
  const newPage = async (body = BODY): Promise<string> => (await storage.createPage({ space, parentPath: '', title: `Runbook ${++pages}`, kind: 'doc' }, { docBody: body })).id;
  const fileOf = async (id: string) => (await storage.requireEntry(id)).absPath;
  const disk = async (id: string) => fs.readFile(await fileOf(id), 'utf8');
  const auditRows = async (id: string) => (await query("SELECT 1 FROM audit_log WHERE target = $1 AND action = 'page.updated'", [id])).length;

  /** A browser tab on the page: a real client of its room. */
  async function openTab(id: string): Promise<Y.Text> {
    const { token } = await authStore.createSession(editor.id);
    const Socket = class extends WS {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { headers: { Cookie: `${session.SESSION_COOKIE_NAME}=${token}` } });
      }
    } as unknown as typeof globalThis.WebSocket;
    const doc = new Y.Doc();
    const provider = new WebsocketProvider(`ws://127.0.0.1:${(httpServer.address() as AddressInfo).port}/collab`, id, doc, { WebSocketPolyfill: Socket, disableBc: true });
    providers.push(provider);
    await expect.poll(() => provider.synced, { timeout: 10_000 }).toBe(true);
    return doc.getText('content');
  }

  it('changes only the lines asked for in the file: front matter and CRLF line endings stay', async () => {
    const call = await connect();
    const id = await newPage();
    const before = (await disk(id)).replace('---\n', '---\nowner_team: platform\n').replace(/\n/g, '\r\n');
    await fs.writeFile(await fileOf(id), before);
    const answer = await call('edit_page', { id, edits: [{ op: 'insert', heading: 'tasks', position: 'end', text: '- check the disks' }, { op: 'replace', oldText: '192.0.2.1', newText: '192.0.2.7' }] });
    expect(answer.isError).toBe(false);
    expect(await disk(id)).toBe(before.replace('- check the logs\r\n', '- check the logs\r\n- check the disks\r\n').replace('192.0.2.1', '192.0.2.7'));
    expect(answer.data.change).toMatchObject({ added: 2, removed: 1 });
    expect(answer.data.change.diff).toContain('-| web | 192.0.2.1 (static) |\n+| web | 192.0.2.7 (static) |');
    expect(answer.data.bodyRevision).toBe((await call('read_page', { id })).data.bodyRevision);
    expect(await auditRows(id)).toBe(1);
  });

  it('writes nothing when one edit fails or nothing changes, and does not sign the next commit then', async () => {
    const call = await connect();
    const id = await newPage();
    const before = await disk(id);
    gitSync.recordEditor(space, { name: 'Somebody else', email: 'else@example.com' });
    const failed = await call('edit_page', { id, edits: [{ op: 'replace', oldText: 'Intro.', newText: 'Changed.' }, { op: 'replace', oldText: 'missing', newText: 'x' }] });
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain('edit 2 of 2 does not apply, nothing was written');
    const same = await call('edit_page', { id, edits: [{ op: 'replace', oldText: 'Intro.', newText: 'Intro.' }] });
    expect(same.data.change).toEqual({ added: 0, removed: 0, diff: '' });
    expect(await disk(id)).toBe(before);
    expect(await auditRows(id)).toBe(0);
    expect(gitSync.authorFor(space).name).toBe('Somebody else');
  });

  it('parallel edits of a closed page both land', async () => {
    const call = await connect();
    const id = await newPage();
    const results = await Promise.all(['a', 'b', 'c'].map((item) => call('edit_page', { id, edits: [{ op: 'insert', heading: 'tasks', position: 'end', text: `- ${item}` }] })));
    expect(results.map((r) => r.isError)).toEqual([false, false, false]);
    // In whatever order they came through.
    const items = /- check the logs\n([^]*?)\n\n### Weekly/.exec(await disk(id))![1].split('\n');
    expect(items.sort()).toEqual(['- a', '- b', '- c']);
  });

  it('an open page: typing that is under way while the edit is written survives, also between two edits', async () => {
    const call = await connect();
    const filler = Array.from({ length: 60 }, (_, i) => `Paragraph ${i} of the runbook, long enough to matter.`).join('\n\n');
    const id = await newPage(BODY.replace('Intro.', `Intro.\n\n${filler}`));
    const tab = await openTab(id);
    // Longer than setYText looks for a character diff in: as one replacement it would take the text between the edits along.
    const longItem = `- check the disks${' and the backups'.repeat(100)}`;
    const at = tab.toString().indexOf('Paragraph 30');
    const cursor = Y.createRelativePositionFromTypeIndex(tab, at);
    tab.insert(at, 'typed before the call. ');
    const pending = call('edit_page', { id, edits: [{ op: 'replace', oldText: '# Runbook', newText: '# Runbook for Acme' }, { op: 'insert', heading: 'tasks', position: 'end', text: longItem }] });
    tab.insert(tab.toString().indexOf('Restart.'), 'Carefully: ');
    const answer = await pending;
    expect(answer.isError).toBe(false);
    const expected = `${BODY.replace('Intro.', `Intro.\n\n${filler}`)}`
      .replace('# Runbook', '# Runbook for Acme')
      .replace('Paragraph 30', 'typed before the call. Paragraph 30')
      .replace('- check the logs', `- check the logs\n${longItem}`)
      .replace('Restart.', 'Carefully: Restart.');
    await expect.poll(() => tab.toString()).toBe(expected);
    await expect.poll(() => collab.getLiveText(id)).toBe(expected);
    // The text between the two edits was not replaced: a cursor there is where it was.
    expect(tab.toString().slice(Y.createAbsolutePositionFromRelativePosition(cursor, tab.doc!)!.index)).toMatch(/^Paragraph 30/);
    await collab.flushDoc(id);
    expect(await disk(id)).toContain(expected);
    expect(await query('SELECT 1 FROM page_text_backups WHERE page_id = $1', [id])).toHaveLength(1);
  });

  it('waits for a room that is still loading and does not write into its empty text', async () => {
    // Rooms are saved and forgotten when their last tab closes.
    collab.initCollab({ startPruning: false });
    const call = await connect();
    const id = await newPage();
    const tab = await openTab(id);
    tab.insert(tab.toString().indexOf('Restart.'), 'Typed here. ');
    await expect.poll(() => collab.getLiveText(id)).toContain('Typed here.');
    const typed = BODY.replace('Restart.', 'Typed here. Restart.');
    let pending!: Promise<Answer>;
    let reopening!: Promise<void>;
    // The room's last save waits for this lock, and the edit for that save; the page is opened again meanwhile.
    await storage.withDocFileLock(id, async () => {
      providers.pop()!.destroy();
      await expect.poll(() => collab.isDocLive(id)).toBe(false);
      pending = call('edit_page', { id, edits: [{ op: 'insert', position: 'end', text: 'Note.' }] });
      await new Promise((resolve) => setTimeout(resolve, 150));
      reopening = collab.ensureDocSeeded(id);
      expect(collab.isDocLive(id)).toBe(true);
    });
    const answer = await pending;
    await reopening;
    expect(answer.isError).toBe(false);
    expect(answer.data.change).toMatchObject({ added: 2, removed: 0 });
    expect(collab.getLiveText(id)).toBe(`${typed}\nNote.\n`);
    expect(answer.data.bodyRevision).toBe(collab.bodyRevision(collab.getLiveText(id)!));
  });

  it('refuses a stale baseRevision, open or closed, and accepts the current one', async () => {
    const call = await connect();
    const id = await newPage();
    const edits = [{ op: 'replace', oldText: 'Restart.', newText: 'Reboot.' }];
    const stale = await call('edit_page', { id, edits, baseRevision: 'stale' });
    expect(stale.text).toContain('revision_conflict');
    const { bodyRevision } = (await call('read_page', { id, heading: 'weekly' })).data;
    const tab = await openTab(id);
    tab.insert(tab.length, 'typed\n');
    await expect.poll(() => collab.getLiveText(id)).toContain('typed');
    expect((await call('edit_page', { id, edits, baseRevision: bodyRevision })).text).toContain('revision_conflict');
    expect(collab.getLiveText(id)).toContain('Restart.');
    expect((await call('edit_page', { id, edits, baseRevision: (await call('read_page', { id })).data.bodyRevision })).isError).toBe(false);
  });

  it('refuses a field it does not know instead of dropping what it was meant to say', async () => {
    const call = await connect();
    const id = await newPage();
    const before = await disk(id);
    const replace = { op: 'replace', oldText: 'Restart.', newText: 'Reboot.' };
    for (const [field, args] of [
      ['headng', { edits: [{ op: 'insert', headng: 'Hosts', position: 'end', text: 'x' }] }],
      ['heading', { edits: [{ ...replace, heading: 'Hosts' }] }],
      ['baseRevison', { edits: [replace], baseRevison: 'stale' }],
    ] as const) {
      const answer = await call('edit_page', { id, ...args });
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain(`"${field}"`);
    }
    expect(await disk(id)).toBe(before);
  });

  it('refuses a NUL character before anything is written', async () => {
    const call = await connect();
    const id = await newPage();
    const before = await disk(id);
    for (const answer of [
      await call('edit_page', { id, edits: [{ op: 'replace', oldText: 'Intro.', newText: 'a\0b' }] }),
      await call('update_page', { id, markdown: 'a\0b' }),
    ]) {
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain('NUL character');
    }
    expect(await disk(id)).toBe(before);
  });

  it('edit_page refuses a `---` that would turn the text of a file without front matter into front matter, open or closed', async () => {
    const call = await connect();
    await storage.setSpaceRootPathCache(other, '', true);
    try {
      const id = (await storage.createPage({ space: other, parentPath: '', title: 'Plain', kind: 'doc' }, { docBody: 'Keep these notes.\n' })).id;
      const writes = [
        ['edit_page', { id, edits: [{ op: 'insert', position: 'start', text: '---' }] }],
        // The reader of front matter skips a byte-order mark.
        ['edit_page', { id, edits: [{ op: 'insert', position: 'start', text: '\uFEFF---' }] }],
      ] as const;
      const refuse = async () => {
        for (const [tool, args] of writes) {
          gitSync.recordEditor(other, { name: 'Somebody else', email: 'else@example.com' });
          expect((await call(tool, args)).text).toContain('would be read as the front matter');
          expect(gitSync.authorFor(other).name).toBe('Somebody else');
        }
      };
      await proposals.setAgentWriteMode(other, 'review');
      await refuse();
      await proposals.setAgentWriteMode(other, 'direct');
      await refuse();
      await openTab(id);
      await refuse();
      expect(collab.getLiveText(id)).toBe('Keep these notes.\n');
      expect(await disk(id)).toBe('Keep these notes.\n');
      expect((await call('edit_page', { id, edits: [{ op: 'insert', position: 'start', text: '***' }] })).isError).toBe(false);
    } finally {
      await storage.setSpaceRootPathCache(other, '', false);
    }
    // Under front matter it is a separator like any other.
    const id = await newPage();
    await call('update_page', { id, markdown: `---\n\n${BODY}` });
    expect((await call('read_page', { id })).data.markdown).toBe(`---\n\n${BODY}`);
  });

  it('keeps the gates of update_page', async () => {
    const id = await newPage();
    const before = await disk(id);
    const args = { id, edits: [{ op: 'replace', oldText: 'Intro.', newText: 'x' }] };
    expect((await (await connect({ user: viewer }))('edit_page', args)).text).toContain('requires editor+ role');
    expect((await (await connect({ scopes: ['read'] }))('edit_page', args)).text).toContain('write scope');
    expect((await (await connect({ confineSpace: other }))('edit_page', args)).text).toBe('page not found');
    expect((await (await connect({ publicSpace: space }))('edit_page', args)).isError).toBe(true);
    const board = await storage.createPage({ space, parentPath: '', title: 'Board', kind: 'board' });
    expect((await (await connect())('edit_page', { ...args, id: board.id })).text).toContain('only supports document pages');
    expect(await disk(id)).toBe(before);
  });

  it('a page hidden from the caller answers like one that does not exist, to reading a part and to editing', async () => {
    const owner = await authStore.createUser({ email: `edit-page-owner-${Date.now()}@test.local`, name: 'Owner', passwordHash: 'x', isAdmin: false });
    await authStore.setMembership(space, owner.id, 'admin');
    const id = await newPage();
    await pageAccess.setAccess(owner, await storage.requireEntry(id), 'restricted', []);
    const before = await disk(id);
    const call = await connect();
    for (const [name, args] of [
      ['edit_page', { id, edits: [{ op: 'replace', oldText: 'not there', newText: 'x' }] }],
      ['edit_page', { id, edits: [{ op: 'insert', position: 'end', text: 'x' }] }],
      ['read_page', { id, heading: 'nope' }],
      ['read_page', { id, startLine: 1 }],
    ] as const) {
      const answer = await call(name, args);
      expect(answer, name).toMatchObject({ isError: true, text: 'page not found' });
    }
    // Confined to another space, the same.
    const confined = await connect({ confineSpace: other });
    expect((await confined('edit_page', { id: await newPage(), edits: [{ op: 'insert', position: 'end', text: 'x' }] })).text).toBe('page not found');
    expect(await disk(id)).toBe(before);
  });

  it('update_page writes a text that starts with `---` as it always did: front matter becomes the file\'s, a separator stays', async () => {
    const call = await connect();
    await storage.setSpaceRootPathCache(other, '', true);
    try {
      for (const markdown of ['---\nowner_team: platform\n---\n# Props\n\nText.\n', '---\n\nBelow a separator.\n']) {
        const id = (await storage.createPage({ space: other, parentPath: '', title: `Plain ${++pages}`, kind: 'doc' }, { docBody: 'Old.\n' })).id;
        expect(await call('update_page', { id, markdown })).toMatchObject({ isError: false });
        expect(await disk(id)).toBe(markdown);
      }
    } finally {
      await storage.setSpaceRootPathCache(other, '', false);
    }
    // Under Folio's own front matter a separator on the first line is part of the text.
    const id = await newPage();
    expect((await call('update_page', { id, markdown: `---\n\n${BODY}` })).isError).toBe(false);
    expect((await call('read_page', { id })).data.markdown).toBe(`---\n\n${BODY}`);
  });

  it('in the public demo an edit may not grow a page past what one write may send', async () => {
    const call = await connect();
    const id = await newPage(`# Big\n\n${'ab '.repeat(1_000)}\n`);
    const before = await disk(id);
    const grow = { id, edits: [{ op: 'replace', oldText: 'ab', newText: 'x'.repeat(1_000), replaceAll: true }] };
    const was = process.env.FOLIO_DEMO_MODE;
    process.env.FOLIO_DEMO_MODE = '1';
    try {
      expect((await call('edit_page', grow)).text).toContain('public demo');
      expect(await disk(id)).toBe(before);
      expect((await call('edit_page', { id, edits: [{ op: 'replace', oldText: 'ab', newText: 'abc', replaceAll: true }] })).isError).toBe(false);
    } finally {
      if (was === undefined) delete process.env.FOLIO_DEMO_MODE;
      else process.env.FOLIO_DEMO_MODE = was;
    }
  });

  it('review mode: edits in a row add up in one proposal, and the page stays as it is', async () => {
    const call = await connect();
    const id = await newPage();
    const before = await disk(id);
    await proposals.setAgentWriteMode(space, 'review');
    try {
      const answers = await Promise.all([
        call('edit_page', { id, edits: [{ op: 'replace', oldText: 'Intro.', newText: 'Start here.' }] }),
        call('edit_page', { id, edits: [{ op: 'replace', oldText: 'Restart.', newText: 'Reboot.' }] }),
      ]);
      // The one that came second holds both.
      const [first, second] = answers.sort((a, b) => a.data.change.added - b.data.change.added);
      expect(first.data).toMatchObject({ status: 'proposed', change: { added: 1, removed: 1 } });
      expect(second.data).toMatchObject({ proposalId: first.data.proposalId, change: { added: 2, removed: 2 } });
      expect(await query('SELECT markdown FROM page_proposals WHERE page_id = $1', [id])).toEqual([{ markdown: BODY.replace('Intro.', 'Start here.').replace('Restart.', 'Reboot.') }]);
      expect((await call('update_page', { id, markdown: BODY.replace(' (static)', '') })).data.change).toMatchObject({ added: 1, removed: 1 });
      expect(await disk(id)).toBe(before);
    } finally {
      await proposals.setAgentWriteMode(space, 'direct');
    }
  });

  it('review mode: refuses to add to a proposal made from an older text, and keeps it', async () => {
    const call = await connect();
    const id = await newPage();
    await proposals.setAgentWriteMode(space, 'review');
    try {
      const first = await call('edit_page', { id, edits: [{ op: 'replace', oldText: 'Intro.', newText: 'Start here.' }] });
      await collab.editDocBody(id, `${BODY}\nTyped at the end.\n`);
      const second = await call('edit_page', { id, edits: [{ op: 'replace', oldText: 'Restart.', newText: 'Reboot.' }] });
      expect(second.isError).toBe(true);
      expect(second.text).toContain(`stale_proposal: the page has changed since your open proposal ${first.data.proposalId}`);
      const open = () => query("SELECT id, markdown FROM page_proposals WHERE page_id = $1 AND status = 'pending'", [id]);
      expect(await open()).toEqual([{ id: first.data.proposalId, markdown: BODY.replace('Intro.', 'Start here.') }]);
      // The way to start over that the message names.
      await call('update_page', { id, markdown: `${BODY}\nTyped at the end.\n\nMore.\n` });
      expect((await call('edit_page', { id, edits: [{ op: 'replace', oldText: 'More.', newText: 'Much more.' }] })).isError).toBe(false);
      expect((await open())[0].markdown).toContain('Much more.');
    } finally {
      await proposals.setAgentWriteMode(space, 'direct');
    }
  });

  it('update_page shows a change nobody asked for', async () => {
    const call = await connect();
    const id = await newPage();
    const answer = await call('update_page', { id, markdown: BODY.replace(' (static)', '').replace('- check the logs', '- check the logs\n- check the disks') });
    expect(answer.data).toMatchObject({ id, change: { added: 2, removed: 1 } });
    expect(answer.data.change.diff).toContain('-| web | 192.0.2.1 (static) |\n+| web | 192.0.2.1 |');
    expect(answer.data.bodyRevision).toBe((await call('read_page', { id })).data.bodyRevision);
  });
});
