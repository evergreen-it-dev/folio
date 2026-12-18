/**
 * One active assistant run per conversation (migration 073) and the atomic start/finish of a run (runs.ts):
 * the user message and the run row are saved together, the answer and the terminal state are saved together.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Short heartbeat/pending-retry tick for this file only (runs.ts reads it once at load).
process.env.ASSISTANT_RUN_HEARTBEAT_MS = '200';

const cursorMock = vi.hoisted(() => {
  let resolveRun: ((text: string) => void) | null = null;
  let rejectRun: ((error: Error) => void) | null = null;
  let captured: { onTextDelta?: (text: string) => void } | null = null;
  return {
    // Cancelling the run (what stop() and a graceful shutdown do) rejects it, like the real SDK's cancel.
    runCursorAssistant: vi.fn((opts: { onRun?: (run: { cancel: () => Promise<void> }) => void; onTextDelta?: (text: string) => void }) => {
      captured = opts;
      return new Promise<string>((resolve, reject) => {
        resolveRun = resolve;
        rejectRun = reject;
        opts.onRun?.({ cancel: async () => reject(new Error('cancelled')) });
      });
    }),
    resolve: (text: string) => resolveRun?.(text),
    reject: (error: Error) => rejectRun?.(error),
    delta: (text: string) => captured?.onTextDelta?.(text),
  };
});

// Fault injection around the real withTransaction: the commit goes through, then the client sees an error (a lost connection after COMMIT).
const faults = vi.hoisted(() => ({ errorAfterCommit: 0 }));
vi.mock('../db/pool.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../db/pool.js')>();
  return {
    ...real,
    withTransaction: async (fn: Parameters<typeof real.withTransaction>[0]) => {
      const result = await real.withTransaction(fn);
      if (faults.errorAfterCommit > 0) {
        faults.errorAfterCommit -= 1;
        throw new Error('connection lost after COMMIT');
      }
      return result;
    },
  };
});

vi.mock('./cursorRuntime.js', () => ({
  AssistantRunCancelledError: class AssistantRunCancelledError extends Error {},
  runCursorAssistant: cursorMock.runCursorAssistant,
}));

const { setUpTestSchema } = await import('../db/testSchema.js');
const { query, queryOne } = await import('../db/pool.js');
const authStore = await import('../auth/store.js');
const assistantStore = await import('./store.js');
const runs = await import('./runs.js');

const route = { provider: 'cursor', modelId: 'auto', secret: 'test-key', source: 'personal', keyName: null } as const;

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil: condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('one active run per conversation, atomic start and finish', () => {
  let teardownSchema: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
  });
  afterAll(async () => {
    await teardownSchema?.();
  });

  async function setup(label: string) {
    const user = await authStore.createUser({ email: `${label}-${randomUUID()}@test.local`, name: label, passwordHash: 'x', isAdmin: false });
    const conversation = await assistantStore.insertConversation({ userId: user.id, title: label, cursorAgentId: `agent-${randomUUID()}`, model: 'auto' });
    const input = { user, conversation, message: 'Hello', runMode: 'ask' as const, currentPath: null, space: null, pageId: null, route };
    return { user, conversation, input };
  }
  const counts = async (conversationId: string) => ({
    messages: Number((await queryOne<{ n: string }>('SELECT count(*) AS n FROM ai_messages WHERE conversation_id = $1', [conversationId]))!.n),
    runs: Number((await queryOne<{ n: string }>('SELECT count(*) AS n FROM ai_runs WHERE conversation_id = $1', [conversationId]))!.n),
  });

  it('the in-memory fast path: two starts fired together in one process create one run and one user message; the second gets 409', async () => {
    const { conversation, input } = await setup('concurrent');
    const results = await Promise.allSettled([runs.startRun(input), runs.startRun(input)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ status: 409 });
    expect(await counts(conversation.id)).toEqual({ messages: 1, runs: 1 });
    cursorMock.resolve('done');
    await waitUntil(async () => (await queryOne<{ status: string }>('SELECT status FROM ai_runs WHERE conversation_id = $1', [conversation.id]))?.status === 'done');
  });

  it('the unique index stops a start that the in-memory gate cannot see (another process), and rolls the message back', async () => {
    const { user, conversation, input } = await setup('index');
    await query(`INSERT INTO ai_runs (conversation_id, user_id, run_mode, status) VALUES ($1, $2, 'ask', 'running')`, [conversation.id, user.id]);
    await expect(runs.startRun(input)).rejects.toMatchObject({ status: 409, message: 'This assistant conversation is already processing a message' });
    expect(await counts(conversation.id)).toEqual({ messages: 0, runs: 1 });
    // The in-memory slot was released: once the other run is over, a start works.
    await query(`UPDATE ai_runs SET status = 'done' WHERE conversation_id = $1`, [conversation.id]);
    await runs.startRun(input);
    expect(await counts(conversation.id)).toEqual({ messages: 1, runs: 2 });
    cursorMock.resolve('ok');
  });

  it('a failure after the message insert leaves neither the message nor the run', async () => {
    const { user, conversation, input } = await setup('rollback');
    // A user that does not exist: the message insert succeeds, the ai_runs insert fails on its foreign key.
    await expect(runs.startRun({ ...input, user: { ...user, id: randomUUID() } })).rejects.toThrow();
    expect(await counts(conversation.id)).toEqual({ messages: 0, runs: 0 });
    // The slot is free again.
    await runs.startRun(input);
    expect(await counts(conversation.id)).toEqual({ messages: 1, runs: 1 });
    cursorMock.resolve('ok');
  });

  const blockTerminal = async () => {
    await query(`CREATE OR REPLACE FUNCTION ai_runs_block_terminal() RETURNS trigger AS $$ BEGIN IF NEW.status <> 'running' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await query(`CREATE TRIGGER ai_runs_block_terminal BEFORE UPDATE ON ai_runs FOR EACH ROW EXECUTE FUNCTION ai_runs_block_terminal()`);
  };
  const unblockTerminal = () => query('DROP TRIGGER IF EXISTS ai_runs_block_terminal ON ai_runs');
  const dbStatus = async (runId: string) => (await queryOne<{ status: string; message_id: string | null }>('SELECT status, message_id FROM ai_runs WHERE id = $1', [runId]))!;
  const memoryStatus = (runId: string) => runs.peek(runId)?.status;

  it('the answer and the terminal state of a run are written together: a failing terminal update leaves no orphan answer', async () => {
    const { conversation, input } = await setup('finish');
    await blockTerminal();
    try {
      const { runId } = await runs.startRun(input);
      cursorMock.resolve('the answer');
      await waitUntil(() => memoryStatus(runId) === 'error', 5000);
      const roles = (await assistantStore.listMessages(conversation.id)).map((m) => m.role);
      expect(roles).toEqual(['user']);
      expect((await dbStatus(runId)).status).toBe('running');
    } finally {
      await unblockTerminal();
    }
  });

  it('a terminal write that keeps failing is retried until it lands, and the conversation is free again', async () => {
    const { conversation, input } = await setup('pending');
    await blockTerminal();
    const { runId } = await runs.startRun(input);
    cursorMock.resolve('the answer');
    await waitUntil(() => memoryStatus(runId) === 'error', 5000);
    expect((await dbStatus(runId)).status).toBe('running');
    // Memory says the run is over, the row is not.
    await unblockTerminal();
    await waitUntil(async () => (await dbStatus(runId)).status === 'error', 3000);
    await runs.startRun(input);
    expect((await counts(conversation.id)).runs).toBe(2);
    cursorMock.resolve('ok');
  });

  it('a stale running row nobody owns is released by the next start; a fresh one answers 409', async () => {
    const { user, conversation, input } = await setup('stale');
    const stale = await queryOne<{ id: string }>(
      `INSERT INTO ai_runs (conversation_id, user_id, run_mode, status, heartbeat_at) VALUES ($1, $2, 'ask', 'running', now() - interval '5 minutes') RETURNING id`,
      [conversation.id, user.id],
    );
    await runs.startRun(input);
    const released = await queryOne<{ status: string; error: string }>('SELECT status, error FROM ai_runs WHERE id = $1', [stale!.id]);
    expect(released?.status).toBe('error');
    expect(released?.error).toContain('abandoned');
    expect(await counts(conversation.id)).toEqual({ messages: 1, runs: 2 });
    cursorMock.resolve('ok');
    const fresh = await setup('fresh');
    await query(`INSERT INTO ai_runs (conversation_id, user_id, run_mode, status) VALUES ($1, $2, 'ask', 'running')`, [fresh.conversation.id, fresh.user.id]);
    await expect(runs.startRun(fresh.input)).rejects.toMatchObject({ status: 409 });
    expect(await counts(fresh.conversation.id)).toEqual({ messages: 0, runs: 1 });
  });

  it('a live run refreshes its heartbeat', async () => {
    const { input } = await setup('heartbeat');
    const { runId } = await runs.startRun(input);
    await query(`UPDATE ai_runs SET heartbeat_at = now() - interval '1 hour' WHERE id = $1`, [runId]);
    await waitUntil(async () => (await queryOne<{ fresh: boolean }>(`SELECT heartbeat_at > now() - interval '10 seconds' AS fresh FROM ai_runs WHERE id = $1`, [runId]))!.fresh, 3000);
    cursorMock.resolve('ok');
  });

  it('stop on a run that is over in memory but still running in the database writes its state', async () => {
    const { user, input } = await setup('stopdangling');
    await blockTerminal();
    const { runId } = await runs.startRun(input);
    cursorMock.resolve('the answer');
    await waitUntil(() => memoryStatus(runId) === 'error', 5000);
    expect((await dbStatus(runId)).status).toBe('running');
    await unblockTerminal();
    await expect(runs.stop(runId, user.id)).resolves.toBe(true);
    expect((await dbStatus(runId)).status).toBe('error');
  });

  it('shutdown aborts a live run, which finishes as cancelled with its partial text', async () => {
    const { conversation, input } = await setup('shutdown');
    const { runId } = await runs.startRun(input);
    cursorMock.delta('partial answer');
    expect(await runs.markRunsInterrupted(3000)).toBeGreaterThanOrEqual(1);
    const row = await queryOne<{ status: string; message_id: string | null; text: string }>('SELECT status, message_id, text FROM ai_runs WHERE id = $1', [runId]);
    expect(row).toMatchObject({ status: 'cancelled', text: 'partial answer' });
    expect(row?.message_id).toBeTruthy();
    expect((await assistantStore.listMessages(conversation.id)).map((m) => `${m.role}:${m.content}`)).toEqual(['user:Hello', 'assistant:partial answer']);
    expect(memoryStatus(runId)).toBe('cancelled');
  });

  it('a start right after a run is over in memory (final write pending) is not blocked', async () => {
    const { conversation, input } = await setup('immediate');
    await blockTerminal();
    const { runId } = await runs.startRun(input);
    cursorMock.resolve('the answer');
    await waitUntil(() => memoryStatus(runId) === 'error', 5000);
    await unblockTerminal();
    await runs.startRun(input);
    expect((await counts(conversation.id)).runs).toBe(2);
    cursorMock.resolve('ok');
  });

  it('a commit that succeeded but errored on the client does not produce a second answer', async () => {
    const { conversation, input } = await setup('lostcommit');
    const { runId } = await runs.startRun(input);
    const events: Array<{ type: string; message?: { id: string } }> = [];
    runs.subscribe(runId, 0, (e) => events.push(e as never));
    faults.errorAfterCommit = 1;
    cursorMock.resolve('the one answer');
    await waitUntil(() => memoryStatus(runId) === 'done', 5000);
    const answers = (await assistantStore.listMessages(conversation.id)).filter((m) => m.role === 'assistant');
    expect(answers).toHaveLength(1);
    const row = await dbStatus(runId);
    expect(row).toMatchObject({ status: 'done', message_id: answers[0]!.id });
    expect(events.find((e) => e.type === 'complete')?.message?.id).toBe(answers[0]!.id);
  });

  it('a run released by someone else, with a newer question already in the conversation, leaves no late answer and ends as an error', async () => {
    const { user, conversation, input } = await setup('released');
    const { runId } = await runs.startRun(input);
    await query(`UPDATE ai_runs SET status = 'error', error = 'server restarted' WHERE id = $1`, [runId]);
    await assistantStore.insertMessage(conversation.id, 'user', 'A newer question');
    await query(`INSERT INTO ai_runs (conversation_id, user_id, run_mode, status) VALUES ($1, $2, 'ask', 'running')`, [conversation.id, user.id]);
    cursorMock.resolve('a late answer');
    await waitUntil(() => memoryStatus(runId) === 'error', 3000);
    expect((await assistantStore.listMessages(conversation.id)).map((m) => m.role)).toEqual(['user', 'user']);
    expect(await dbStatus(runId)).toMatchObject({ status: 'error', message_id: null });
  });

  it('the stale sweep releases a crashed process\'s run without anyone starting a new one', async () => {
    const { user, conversation } = await setup('sweep');
    const row = await queryOne<{ id: string }>(
      `INSERT INTO ai_runs (conversation_id, user_id, run_mode, status, heartbeat_at) VALUES ($1, $2, 'ask', 'running', now() - interval '10 minutes') RETURNING id`,
      [conversation.id, user.id],
    );
    await waitUntil(async () => (await dbStatus(row!.id)).status === 'error', 3000);
  });

  it('a permanent database error drops a pending terminal write instead of retrying it forever', async () => {
    const { input } = await setup('permanent');
    await blockTerminal();
    const { runId } = await runs.startRun(input);
    cursorMock.resolve('the answer');
    await waitUntil(() => memoryStatus(runId) === 'error', 5000);
    await waitUntil(() => runs.pendingFinalCount() === 1, 3000);
    await unblockTerminal();
    await query(`CREATE OR REPLACE FUNCTION ai_runs_block_terminal() RETURNS trigger AS $$ BEGIN IF NEW.status <> 'running' THEN RAISE EXCEPTION 'injected' USING ERRCODE = '23514'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await query(`CREATE TRIGGER ai_runs_block_terminal BEFORE UPDATE ON ai_runs FOR EACH ROW EXECUTE FUNCTION ai_runs_block_terminal()`);
    try {
      await waitUntil(() => runs.pendingFinalCount() === 0, 3000);
      expect((await dbStatus(runId)).status).toBe('running');
    } finally {
      await unblockTerminal();
    }
    await query(`UPDATE ai_runs SET status = 'done' WHERE id = $1`, [runId]);
  });

  it('recoverAfterRestart releases rows with a stale heartbeat and leaves a fresh one alone', async () => {
    const { user, conversation } = await setup('recover');
    const stale = await queryOne<{ id: string }>(
      `INSERT INTO ai_runs (conversation_id, user_id, run_mode, status, heartbeat_at) VALUES ($1, $2, 'ask', 'running', now() - interval '10 minutes') RETURNING id`,
      [conversation.id, user.id],
    );
    expect(await runs.recoverAfterRestart()).toBeGreaterThanOrEqual(1);
    expect((await dbStatus(stale!.id)).status).toBe('error');
    const fresh = await queryOne<{ id: string }>(`INSERT INTO ai_runs (conversation_id, user_id, run_mode, status) VALUES ($1, $2, 'ask', 'running') RETURNING id`, [conversation.id, user.id]);
    await runs.recoverAfterRestart();
    expect((await dbStatus(fresh!.id)).status).toBe('running');
    await query(`UPDATE ai_runs SET status = 'done' WHERE id = $1`, [fresh!.id]);
  });

  it('migration 073 keeps the newest running run per conversation and errors the older ones', async () => {
    const { user, conversation } = await setup('migrate');
    const other = await setup('migrate-other');
    await query('DROP INDEX ai_runs_one_active_per_conversation');
    const ins = (conv: string, startedAgo: string, status = 'running') =>
      queryOne<{ id: string }>(
        `INSERT INTO ai_runs (conversation_id, user_id, run_mode, status, started_at) VALUES ($1, $2, 'ask', $3, now() - $4::interval) RETURNING id`,
        [conv, user.id, status, startedAgo],
      );
    const oldest = await ins(conversation.id, '3 minutes');
    const middle = await ins(conversation.id, '2 minutes');
    const newest = await ins(conversation.id, '1 minute');
    const finished = await ins(conversation.id, '4 minutes', 'done');
    const lone = await ins(other.conversation.id, '1 minute');
    const sql = readFileSync(new URL('../../db/migrations/073_ai_runs_one_active.sql', import.meta.url), 'utf8');
    await query(sql);
    const status = async (id: string) => (await queryOne<{ status: string; error: string | null }>('SELECT status, error FROM ai_runs WHERE id = $1', [id]))!;
    expect(await status(newest!.id)).toMatchObject({ status: 'running' });
    expect(await status(lone!.id)).toMatchObject({ status: 'running' });
    expect(await status(finished!.id)).toMatchObject({ status: 'done' });
    for (const id of [oldest!.id, middle!.id]) {
      const s = await status(id);
      expect(s.status).toBe('error');
      expect(s.error).toContain('superseded');
    }
    // The index is back and rejects a second active run.
    await expect(ins(conversation.id, '0 seconds')).rejects.toMatchObject({ code: '23505', constraint: 'ai_runs_one_active_per_conversation' });
  });
});
