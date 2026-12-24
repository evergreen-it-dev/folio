/**
 * What a run may carry with it and how long it may go on, through the real RunManager, store and tools on
 * PostgreSQL; the model behind the OpenAI-compatible connection is a stubbed global fetch.
 *  - a run confined to a space (space-level connection) is sent only turns of runs confined to the same space;
 *  - deactivating the account ends its runs, and a tool call of a run that is still there is refused.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '../../shared/contracts.js';
import type { AssistantRoute } from './runtime/types.js';

vi.mock('./guardedFetch.js', () => ({ createGuardedFetch: () => (...args: Parameters<typeof fetch>) => globalThis.fetch(...args) }));

const { setUpTestSchema, deleteTestSpace } = await import('../db/testSchema.js');
const { query, queryOne } = await import('../db/pool.js');
const authStore = await import('../auth/store.js');
const storage = await import('../storage.js');
const assistantStore = await import('./store.js');
const runs = await import('./runs.js');
const { buildAssistantTools } = await import('./tools.js');

interface ModelRequest {
  messages: Array<{ role: string; content: unknown }>;
}

const route = (scope: 'space' | 'user'): AssistantRoute => ({
  provider: 'openai',
  modelId: 'm',
  secret: 'test-key',
  source: scope === 'space' ? 'space' : 'personal',
  keyName: null,
  // An address, so that the URL policy needs no DNS; every request is stubbed.
  baseUrl: 'https://8.8.8.8/v1',
  scope,
});

describe('the boundaries of an assistant run', () => {
  let teardownSchema: () => Promise<void>;
  let member: User;
  let space: string;
  let otherSpace: string;
  let requests: ModelRequest[] = [];

  function answerWith(text: string): void {
    vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)) as ModelRequest);
      return new Response(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
  }

  const conversationOf = (user: User) =>
    assistantStore.insertConversation({ userId: user.id, title: 'Talk', cursorAgentId: `agent-${randomUUID()}`, model: 'openai:m' });

  /** One turn; returns everything the model was sent for it. */
  async function turn(conversation: Awaited<ReturnType<typeof conversationOf>>, message: string, answer: string, at: { scope: 'space' | 'user'; space: string }): Promise<string> {
    requests = [];
    answerWith(answer);
    const { runId } = await runs.startRun({ user: member, conversation, message, runMode: 'ask', currentPath: null, space: at.space, pageId: null, route: route(at.scope) });
    await vi.waitFor(() => expect(runs.peek(runId)?.status).toBe('done'), 5000);
    return JSON.stringify(requests.map((r) => r.messages));
  }

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    member = await authStore.createUser({ email: 'member@example.com', name: 'Member', passwordHash: 'x', isAdmin: false });
    space = (await storage.createSpace(`Boundary ${Date.now()}`, member.id)).slug;
    otherSpace = (await storage.createSpace(`Other ${Date.now()}`, member.id)).slug;
    for (const slug of [space, otherSpace]) await authStore.setMembership(slug, member.id, 'editor');
  });

  afterEach(() => vi.unstubAllGlobals());

  afterAll(async () => {
    for (const slug of [space, otherSpace]) await deleteTestSpace(slug);
    await teardownSchema();
  });

  it("a space's own connection gets only the turns that were already confined to that space", async () => {
    const conversation = await conversationOf(member);
    const inSpace = { scope: 'space', space } as const;
    const first = await turn(conversation, 'question-confined-1', 'answer-confined-1', inSpace);
    expect(first).not.toContain('Earlier messages of this conversation are not shown');

    // Started in the same space, but free to read everywhere; and one confined to another space.
    const own = await turn(conversation, 'question-free', 'answer-free', { scope: 'user', space });
    expect(own).toContain('answer-confined-1');
    await turn(conversation, 'question-elsewhere', 'answer-elsewhere', { scope: 'space', space: otherSpace });
    // A turn from before the confinement was recorded.
    await assistantStore.insertMessage(conversation.id, 'assistant', 'answer-unknown');

    const sent = await turn(conversation, 'question-confined-2', 'answer-confined-2', inSpace);
    for (const withheld of ['question-free', 'answer-free', 'question-elsewhere', 'answer-elsewhere', 'answer-unknown']) expect(sent).not.toContain(withheld);
    for (const kept of ['question-confined-1', 'answer-confined-1', 'question-confined-2', 'Earlier messages of this conversation are not shown']) expect(sent).toContain(kept);
    // Nothing is taken from the person, and their own connection still gets the whole conversation.
    expect(await turn(conversation, 'question-last', 'answer-last', { scope: 'user', space })).toContain('answer-elsewhere');
  });

  it('a new space under the slug of a deleted one does not inherit confined turns', async () => {
    const name = `Slug ${Date.now()}`;
    const slug = (await storage.createSpace(name, member.id)).slug;
    await authStore.setMembership(slug, member.id, 'editor');
    const conversation = await conversationOf(member);
    await turn(conversation, 'question-old', 'answer-old', { scope: 'space', space: slug });
    await deleteTestSpace(slug);
    expect((await storage.createSpace(name, member.id)).slug).toBe(slug);
    await authStore.setMembership(slug, member.id, 'editor');
    expect(await turn(conversation, 'question-new', 'answer-new', { scope: 'space', space: slug })).not.toContain('answer-old');
    await deleteTestSpace(slug);
  });

  it('deactivating the account ends its running run and nobody else\'s', async () => {
    const leaver = await authStore.createUser({ email: 'leaver@example.com', name: 'Leaver', passwordHash: 'x', isAdmin: false });
    let asked = 0;
    vi.stubGlobal('fetch', (_url: unknown, init: RequestInit) => {
      asked += 1;
      return new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    });
    const start = async (user: User) =>
      (await runs.startRun({ user, conversation: await conversationOf(user), message: 'go', runMode: 'ask', currentPath: null, space: null, pageId: null, route: route('user') })).runId;
    const [theirs, mine] = [await start(leaver), await start(member)];
    await vi.waitFor(() => expect(asked).toBe(2), 3000);

    await authStore.updateUser(leaver.id, { disabled: true });
    await vi.waitFor(async () => expect((await queryOne<{ status: string }>('SELECT status FROM ai_runs WHERE id = $1', [theirs]))?.status).toBe('cancelled'), 3000);
    expect(runs.peek(mine)?.status).toBe('running');
    await runs.stop(mine, member.id);
  });

  it('a tool call is refused once the account is deactivated or no longer the administrator it was', async () => {
    const admin = await authStore.createUser({ email: 'admin@example.com', name: 'Admin', passwordHash: 'x', isAdmin: true });
    const { tools, close } = await buildAssistantTools(admin, 'agent', { runId: 'r', conversationId: 'c', space: null, pageId: null });
    const refused = async () => {
      const result = (await tools.list_spaces!.execute({} as never, {} as never)) as { isError?: boolean };
      return result.isError === true;
    };
    expect(await refused()).toBe(false);
    await query('UPDATE users SET is_admin = false WHERE id = $1', [admin.id]);
    expect(await refused()).toBe(true);
    await query('UPDATE users SET is_admin = true, disabled = true WHERE id = $1', [admin.id]);
    expect(await refused()).toBe(true);
    await close();
  });
});
