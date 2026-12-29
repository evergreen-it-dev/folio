import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withSpaceSavesPaused } from './collab.js';
import { closeRedis, getRedis, withSpaceLock } from './db/redis.js';

// Redis exists only once a test calls getRedis(); until then withSpaceLock sees it offline.
const redis = vi.hoisted(() => ({ set: vi.fn(), eval: vi.fn(async () => 1) }));
vi.mock('ioredis', () => ({
  default: class {
    status = 'ready';
    set = redis.set;
    eval = redis.eval;
    on() { return this; }
    disconnect() {}
  },
}));

function gate(): { open: () => void; wait: Promise<void> } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { open, wait };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('withSpaceLock without Redis', () => {
  it('runs the callers of one space one at a time, in arrival order, and other spaces alongside', async () => {
    const events: string[] = [];
    let running = 0;
    let most = 0;
    const holder = gate();
    const entered = gate();
    const first = withSpaceLock('fifo', async () => {
      events.push('first');
      entered.open();
      await holder.wait;
    });
    const rest = [2, 3, 4].map((n) => withSpaceLock('fifo', async () => {
      running += 1;
      most = Math.max(most, running);
      events.push(`start ${n}`);
      await sleep(5);
      events.push(`end ${n}`);
      running -= 1;
    }));
    await withSpaceLock('fifo-other', async () => { events.push('other'); });
    await entered.wait;
    // The other space did not wait for this one; which of the two started first is not promised.
    expect([...events].sort()).toEqual(['first', 'other']);
    holder.open();
    await Promise.all([first, ...rest]);
    expect(most).toBe(1);
    expect(events.filter((e) => e !== 'other')).toEqual(['first', 'start 2', 'end 2', 'start 3', 'end 3', 'start 4', 'end 4']);
  });

  it('fails a caller that waited past waitMs with 503 and never runs it, without breaking the queue', async () => {
    const holder = gate();
    const held = withSpaceLock('timeout', () => holder.wait);
    const late = vi.fn(async () => 'late');
    const patient = withSpaceLock('timeout', async () => 'patient');
    await expect(withSpaceLock('timeout', late, { waitMs: 20 })).rejects.toMatchObject({ status: 503 });
    await expect(withSpaceLock('timeout', late, { waitMs: 0 })).rejects.toMatchObject({ status: 503 });
    holder.open();
    await held;
    await expect(patient).resolves.toBe('patient');
    await expect(withSpaceLock('timeout', async () => 'next')).resolves.toBe('next');
    expect(late).not.toHaveBeenCalled();
  });

  it('releases the space when the holder throws', async () => {
    const failing = withSpaceLock('throws', async () => {
      await sleep(5);
      throw new Error('boom');
    });
    const next = withSpaceLock('throws', async () => 'ok');
    await expect(failing).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ok');
  });

  it('lets a merge drain the holder and refuses the queued callers instead of deadlocking', async () => {
    const holder = gate();
    const merge = gate();
    const held = withSpaceLock('merge', () => holder.wait);
    const queued = vi.fn(async () => 'queued');
    const waiting = withSpaceLock('merge', queued);
    const merging = withSpaceSavesPaused('merge', async () => {
      await merge.wait;
      return 'merged';
    });
    await expect(withSpaceLock('merge', async () => {}, { waitMs: 20 })).rejects.toMatchObject({ status: 503 });
    holder.open();
    await held;
    await expect(waiting).rejects.toMatchObject({ status: 503 });
    expect(queued).not.toHaveBeenCalled();
    merge.open();
    await expect(merging).resolves.toBe('merged');
    await expect(withSpaceLock('merge', async () => 'after')).resolves.toBe('after');
  });

  it('lets newly arriving callers wait outside the mutex and succeed once a short merge pause finishes', async () => {
    const events: string[] = [];
    const merge = gate();
    const merging = withSpaceSavesPaused('merge-wait', async () => {
      events.push('merge-start');
      await merge.wait;
      events.push('merge-end');
      return 'merged';
    });
    await sleep(10);
    const newcomer = withSpaceLock('merge-wait', async () => {
      events.push('newcomer');
      return 'newcomer-ok';
    }, { waitMs: 500 });
    await sleep(30);
    expect(events).toEqual(['merge-start']);
    merge.open();
    await expect(merging).resolves.toBe('merged');
    await expect(newcomer).resolves.toBe('newcomer-ok');
    expect(events).toEqual(['merge-start', 'merge-end', 'newcomer']);
  });
});

describe('withSpaceLock with Redis ready', () => {
  beforeEach(() => {
    redis.set.mockReset();
    getRedis();
  });
  afterEach(() => closeRedis());

  it('counts the local wait against waitMs', async () => {
    // The holder gets the Redis lock; afterwards another process keeps it.
    redis.set.mockResolvedValueOnce('OK').mockResolvedValue(null);
    const held = withSpaceLock('budget', () => sleep(200));
    const fn = vi.fn(async () => 'never');
    const started = Date.now();
    await expect(withSpaceLock('budget', fn, { waitMs: 350 })).rejects.toMatchObject({ status: 503 });
    // Without the shared budget the caller would wait 200 ms locally, then 350 ms more on Redis.
    expect(Date.now() - started).toBeLessThan(500);
    expect(redis.set.mock.calls.length).toBeGreaterThan(1);
    expect(fn).not.toHaveBeenCalled();
    await held;
  });

  it('stops retrying Redis once waitMs expires even if the lock frees afterwards', async () => {
    const started = Date.now();
    redis.set.mockImplementation(async () => (Date.now() - started >= 60 ? 'OK' : null));
    const fn = vi.fn(async () => 'late');
    await expect(withSpaceLock('redis-expired', fn, { waitMs: 50 })).rejects.toMatchObject({ status: 503 });
    expect(fn).not.toHaveBeenCalled();
  });

  it('rejects a stalled SET and releases a late grant without running the writer', async () => {
    const reply = gate();
    redis.set.mockImplementationOnce(async () => { await reply.wait; return 'OK'; });
    const fn = vi.fn(async () => 'late');
    const pending = withSpaceLock('late-grant', fn, { waitMs: 20 });
    const outcome = await Promise.race([pending.catch((e) => e.status), sleep(150)]);
    reply.open();
    await pending.catch(() => {});
    await sleep(0);
    expect(outcome).toBe(503);
    expect(fn).not.toHaveBeenCalled();
    expect(redis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'folio:lock:space:late-grant', redis.set.mock.calls[0][1]);
  });

  it('fails with 503 on a Redis error or timeout, never unlocked, and frees the space', async () => {
    const fn = vi.fn(async () => 'never');
    redis.set.mockRejectedValueOnce(new Error('connection lost'));
    await expect(withSpaceLock('redis-down', fn)).rejects.toMatchObject({ status: 503 });
    redis.set.mockResolvedValue(null);
    await expect(withSpaceLock('redis-down', fn, { waitMs: 50 })).rejects.toMatchObject({ status: 503 });
    expect(fn).not.toHaveBeenCalled();
    redis.set.mockResolvedValue('OK');
    await expect(withSpaceLock('redis-down', async () => 'ok')).resolves.toBe('ok');
  });
});
