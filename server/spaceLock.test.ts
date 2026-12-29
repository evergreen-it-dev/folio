import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withSpaceSavesPaused } from './collab.js';
import { closeRedis, getRedis, onSpaceLocked, withGitSpaceLock, withSpaceLock } from './db/redis.js';

// Redis exists only once a test calls getRedis(); until then withSpaceLock sees it offline.
const redis = vi.hoisted(() => ({ status: 'ready', clients: 0, set: vi.fn(), eval: vi.fn(async () => 1) }));
vi.mock('ioredis', () => ({
  default: class {
    constructor() { redis.clients++; }
    get status() { return redis.status; }
    set = redis.set;
    eval = redis.eval;
    on() { return this; }
    disconnect() {}
  },
}));

// storage.ts asks the database at every lock: two first connections would race for the order these tests check.
onSpaceLocked(async () => {});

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
    redis.eval.mockReset();
    redis.eval.mockResolvedValue(1);
    redis.status = 'ready';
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

  /** A Redis that keeps one owner per key, as SET NX and the renew and release scripts do. */
  function realKeys(): Map<string, string> {
    const keys = new Map<string, string>();
    redis.set.mockImplementation(async (key: string, token: string) => (keys.has(key) ? null : (keys.set(key, token), 'OK')));
    redis.eval.mockImplementation(async (...args: unknown[]) => {
      const [script, , key, token] = args as [string, number, string, string];
      if (keys.get(key) !== token) return 0;
      if (script.includes('"del"')) keys.delete(key);
      return 1;
    });
    return keys;
  }

  it('uses the Redis lock its own chain holds, also below the lock of another space, and keeps it until the outermost ends', async () => {
    const keys = realKeys();
    await withSpaceLock('outer', () => withSpaceLock('inner', async () => {
      await expect(withGitSpaceLock('outer', async () => 'git', { waitMs: 50 })).resolves.toBe('git');
      await expect(withGitSpaceLock('inner', async () => 'git', { waitMs: 50 })).resolves.toBe('git');
      expect([...keys.keys()].sort()).toEqual(['folio:lock:space:inner', 'folio:lock:space:outer']);
    }));
    expect(redis.set).toHaveBeenCalledTimes(2);
    expect(keys.size).toBe(0);
    // The mutex in this process stays as it was: not re-entrant.
    await withSpaceLock('outer', () => expect(withSpaceLock('outer', async () => 'never', { waitMs: 20 })).rejects.toMatchObject({ status: 503 }));
  });

  it('makes a caller outside the chain wait, and work the chain left behind once its lock is given back', async () => {
    const keys = realKeys();
    const holder = gate();
    const late = gate();
    const fn = vi.fn(async () => 'ran');
    let leftBehind!: Promise<string>;
    const held = withSpaceLock('chain', async () => {
      leftBehind = late.wait.then(() => withGitSpaceLock('chain', fn, { waitMs: 50 }));
      leftBehind.catch(() => {});
      await holder.wait;
    });
    await sleep(5);
    await expect(withGitSpaceLock('chain', fn, { waitMs: 50 })).rejects.toMatchObject({ status: 503 });
    holder.open();
    await held;
    keys.set('folio:lock:space:chain', 'another process');
    late.open();
    await expect(leftBehind).rejects.toMatchObject({ status: 503 });
    expect(fn).not.toHaveBeenCalled();
  });

  const renewals = () => redis.eval.mock.calls.filter((call) => String((call as unknown[])[0]).includes('"pexpire"')).length;

  it('asks Redis whether its chain still holds the lock, and takes no second one', async () => {
    realKeys();
    redis.eval.mockClear();
    await withSpaceLock('owned', async () => {
      await expect(withGitSpaceLock('owned', async () => 'git')).resolves.toBe('git');
      expect(renewals()).toBe(1);
    });
    expect(redis.set).toHaveBeenCalledTimes(1);
  });

  it('refuses nested work once a renewal found the lock gone, even if the key looks right again', async () => {
    const keys = realKeys();
    const key = 'folio:lock:space:renewal';
    const fn = vi.fn(async () => 'never');
    await withSpaceLock('renewal', async () => {
      const token = keys.get(key)!;
      keys.set(key, 'another process');
      redis.eval.mockClear();
      await vi.waitFor(() => expect(renewals()).toBeGreaterThan(0));
      keys.set(key, token);
      await expect(withGitSpaceLock('renewal', fn)).rejects.toMatchObject({ status: 503 });
    }, { ttlMs: 30 });
    expect(fn).not.toHaveBeenCalled();
  });

  it('refuses nested work when another process took the lock between two renewals', async () => {
    const keys = realKeys();
    const key = 'folio:lock:space:taken';
    const fn = vi.fn(async () => 'never');
    await withSpaceLock('taken', async () => {
      const token = keys.get(key)!;
      keys.set(key, 'another process');
      await expect(withGitSpaceLock('taken', fn)).rejects.toMatchObject({ status: 503 });
      // Lost once is lost for the whole chain.
      keys.set(key, token);
      await expect(withGitSpaceLock('taken', fn)).rejects.toMatchObject({ status: 503 });
    });
    expect(fn).not.toHaveBeenCalled();
  });

  it.each([
    ['fails', async () => { throw new Error('connection lost'); }],
    ['does not answer in time', () => new Promise<number>(() => {})],
  ])('refuses nested work when the question whether the lock is held %s', async (_how, answer) => {
    realKeys();
    const fn = vi.fn(async () => 'never');
    await withSpaceLock('unknown', async () => {
      redis.eval.mockImplementationOnce(answer);
      await expect(withGitSpaceLock('unknown', fn, { waitMs: 20 })).rejects.toMatchObject({ status: 503 });
    });
    expect(fn).not.toHaveBeenCalled();
  });

  it.each(['before a renewal failed', 'after a renewal failed'])('refuses nested work while Redis is gone, and once it is back: %s', async (when) => {
    realKeys();
    const fn = vi.fn(async () => 'never');
    await withSpaceLock('offline', async () => {
      if (when === 'after a renewal failed') {
        redis.eval.mockClear();
        redis.eval.mockImplementationOnce(async () => { throw new Error('connection lost'); });
        await vi.waitFor(() => expect(renewals()).toBeGreaterThan(0));
      }
      redis.status = 'reconnecting';
      await expect(withGitSpaceLock('offline', fn)).rejects.toMatchObject({ status: 503 });
      redis.status = 'ready';
      await expect(withGitSpaceLock('offline', fn)).rejects.toMatchObject({ status: 503 });
    }, { ttlMs: 60 });
    expect(fn).not.toHaveBeenCalled();
    // Without a lock in Redis to lose, a space goes on in this process alone.
    redis.status = 'reconnecting';
    await expect(withSpaceLock('offline', () => withGitSpaceLock('offline', async () => 'local'))).resolves.toBe('local');
  });

  it('does not trust a yes this process read after the lock had time to end', async () => {
    realKeys();
    const fn = vi.fn(async () => 'never');
    await withSpaceLock('paused', async () => {
      redis.eval.mockImplementationOnce(async () => {
        // The event loop stands still with the answer already there.
        const until = performance.now() + 60;
        while (performance.now() < until);
        return 1;
      });
      await expect(withGitSpaceLock('paused', fn)).rejects.toMatchObject({ status: 503 });
      await expect(withGitSpaceLock('paused', fn)).rejects.toMatchObject({ status: 503 });
    }, { ttlMs: 40 });
    expect(fn).not.toHaveBeenCalled();
  });

  it('goes on renewing after one failed renewal: others stay out, and nothing more starts below it', async () => {
    const ends = new Map<string, { token: string; at: number }>();
    const alive = (key: string) => (ends.get(key)?.at ?? 0) > Date.now();
    redis.set.mockImplementation(async (key: string, token: string, _px: string, ttl: number) =>
      alive(key) ? null : (ends.set(key, { token, at: Date.now() + ttl }), 'OK'));
    let failures = 1;
    redis.eval.mockImplementation(async (...args: unknown[]) => {
      const [script, , key, token, ttl] = args as [string, number, string, string, number];
      if (script.includes('"pexpire"') && failures-- > 0) throw new Error('connection lost');
      if (!alive(key) || ends.get(key)!.token !== token) return 0;
      if (script.includes('"del"')) ends.delete(key);
      else ends.set(key, { token, at: Date.now() + ttl });
      return 1;
    });
    const fn = vi.fn(async () => 'never');
    await withSpaceLock('transient', async () => {
      await sleep(450);
      expect(await redis.set('folio:lock:space:transient', 'another process', 'PX', 150)).toBeNull();
      await expect(withGitSpaceLock('transient', fn)).rejects.toMatchObject({ status: 503 });
    }, { ttlMs: 150 });
    expect(fn).not.toHaveBeenCalled();
    expect(ends.size).toBe(0);
  });

  it('gives the space back in this process when Redis does not answer the release', async () => {
    realKeys();
    redis.eval.mockImplementation(() => new Promise<number>(() => {}));
    const held = withSpaceLock('frozen', async () => 'done', { waitMs: 20 });
    expect(await Promise.race([held, sleep(500).then(() => 'still waiting')])).toBe('done');
    realKeys();
    await expect(withSpaceLock('frozen', async () => 'next')).resolves.toBe('next');
  });

  it('releases the key once Redis is back when the connection dropped during the work, without waiting for it', async () => {
    const keys = realKeys();
    const answer = redis.eval.getMockImplementation()! as (...args: unknown[]) => Promise<number>;
    const back = gate();
    const held = withSpaceLock('dropped', async () => {
      redis.status = 'reconnecting';
      // As the offline queue of ioredis: a command sent now is answered after the reconnection.
      redis.eval.mockImplementation(async (...args: unknown[]) => { await back.wait; return answer(...args); });
      return 'done';
    }, { waitMs: 20 });
    expect(await Promise.race([held, sleep(500).then(() => 'still waiting')])).toBe('done');
    expect(redis.eval).toHaveBeenLastCalledWith(expect.stringContaining('"del"'), 1, 'folio:lock:space:dropped', expect.any(String));
    back.open();
    await vi.waitFor(() => expect(keys.size).toBe(0));
  });

  it('refuses nested work after Redis was closed, and does not connect again for it', async () => {
    realKeys();
    const fn = vi.fn(async () => 'never');
    await withSpaceLock('closed', async () => {
      await closeRedis();
      const clients = redis.clients;
      await expect(withGitSpaceLock('closed', fn)).rejects.toMatchObject({ status: 503 });
      expect(redis.clients).toBe(clients);
    });
    expect(fn).not.toHaveBeenCalled();
  });

  it('sends the renewal while Redis reconnects, so that the key outlives the outage', async () => {
    realKeys();
    const fn = vi.fn(async () => 'never');
    await withSpaceLock('outage', async () => {
      redis.status = 'reconnecting';
      redis.eval.mockClear();
      await vi.waitFor(() => expect(renewals()).toBeGreaterThan(0));
      redis.status = 'ready';
      await expect(withGitSpaceLock('outage', fn)).rejects.toMatchObject({ status: 503 });
    }, { ttlMs: 30 });
    expect(fn).not.toHaveBeenCalled();
  });

  const settled = (work: Promise<unknown>) => Promise.race([work.then(() => true, () => true), sleep(20).then(() => false)]);

  it.each(['confirms', 'refuses'])('keeps the key when its holder ends while nested work asks for it, and Redis %s', async (how) => {
    const keys = realKeys();
    const key = 'folio:lock:space:asking';
    const asked = gate();
    const answer = gate();
    const evaluate = redis.eval.getMockImplementation()! as (...args: unknown[]) => Promise<number>;
    redis.eval.mockImplementationOnce(async (...args: unknown[]) => {
      const reply = await evaluate(...args);
      asked.open();
      await answer.wait;
      if (how === 'refuses') throw new Error('connection lost');
      return reply;
    });
    let token: string | undefined;
    const fn = vi.fn(async () => keys.get(key));
    let nested!: Promise<string | undefined>;
    const held = withSpaceLock('asking', async () => {
      token = keys.get(key);
      nested = withGitSpaceLock('asking', fn);
      nested.catch(() => {});
      await asked.wait;
    });
    expect(await settled(held)).toBe(true);
    expect(await redis.set(key, 'another process')).toBeNull();
    answer.open();
    if (how === 'confirms') await expect(nested).resolves.toBe(token);
    else await expect(nested).rejects.toMatchObject({ status: 503 });
    expect(fn).toHaveBeenCalledTimes(how === 'confirms' ? 1 : 0);
    expect(keys.size).toBe(0);
  });

  it.each(['ends', 'throws'])('keeps and renews the key for nested work its holder left running, until that work %s', async (how) => {
    const keys = realKeys();
    const key = 'folio:lock:space:running';
    const work = gate();
    let nested!: Promise<void>;
    const held = withSpaceLock('running', async () => {
      const started = gate();
      nested = withGitSpaceLock('running', async () => {
        started.open();
        await work.wait;
        if (how === 'throws') throw new Error('boom');
      });
      nested.catch(() => {});
      await started.wait;
    }, { ttlMs: 30 });
    expect(await settled(held)).toBe(true);
    redis.eval.mockClear();
    await vi.waitFor(() => expect(renewals()).toBeGreaterThan(1));
    expect(await redis.set(key, 'another process')).toBeNull();
    const writer = vi.fn(async () => 'wrote');
    await expect(withSpaceLock('running', writer, { waitMs: 30 })).rejects.toMatchObject({ status: 503 });
    expect(writer).not.toHaveBeenCalled();
    work.open();
    if (how === 'throws') await expect(nested).rejects.toThrow('boom');
    else await nested;
    expect(keys.size).toBe(0);
    await expect(withSpaceLock('running', writer)).resolves.toBe('wrote');
  });

  it('lends the key to nobody new once its holder has ended, while the work it left behind still runs', async () => {
    const keys = realKeys();
    const key = 'folio:lock:space:closing';
    const work = gate();
    const late = gate();
    const fn = vi.fn(async () => 'never');
    let token: string | undefined;
    let nested!: Promise<void>;
    let refused!: Promise<string>;
    let next!: Promise<string | undefined>;
    const held = withSpaceLock('closing', async () => {
      token = keys.get(key);
      const started = gate();
      nested = withGitSpaceLock('closing', () => { started.open(); return work.wait; });
      await started.wait;
      refused = late.wait.then(() => withSpaceLock('closing', fn, { waitMs: 30 }));
      next = late.wait.then(() => withGitSpaceLock('closing', async () => keys.get(key)));
      refused.catch(() => {});
      next.catch(() => {});
    });
    expect(await settled(held)).toBe(true);
    late.open();
    await expect(refused).rejects.toMatchObject({ status: 503 });
    expect(fn).not.toHaveBeenCalled();
    expect(await settled(next)).toBe(false);
    expect(keys.get(key)).toBe(token);
    work.open();
    await nested;
    const own = await next;
    expect(own).toEqual(expect.any(String));
    expect(own).not.toBe(token);
    expect(keys.size).toBe(0);
  });

  it('does not block a git lock whose unawaited space lock asks for the git lock again', async () => {
    const keys = realKeys();
    const again = gate();
    let nested!: Promise<string>;
    const held = withGitSpaceLock('cycle', async () => {
      const started = gate();
      nested = withSpaceLock('cycle', async () => {
        started.open();
        await again.wait;
        return withGitSpaceLock('cycle', async () => 'never', { waitMs: 30 });
      });
      nested.catch(() => {});
      await started.wait;
    });
    again.open();
    expect(await settled(held)).toBe(true);
    // Its own chain still holds the key: refused after waitMs, not stuck.
    await expect(nested).rejects.toMatchObject({ status: 503 });
    expect(keys.size).toBe(0);
    await expect(withGitSpaceLock('cycle', async () => 'next')).resolves.toBe('next');
  });

  it('gives a task left behind a lock of its own when the key is free again', async () => {
    const keys = realKeys();
    const key = 'folio:lock:space:left';
    const late = gate();
    let token: string | undefined;
    let task!: Promise<string | undefined>;
    await withSpaceLock('left', async () => {
      token = keys.get(key);
      task = late.wait.then(() => withGitSpaceLock('left', async () => keys.get(key)));
      task.catch(() => {});
    });
    expect(keys.size).toBe(0);
    late.open();
    const own = await task;
    expect(own).toEqual(expect.any(String));
    expect(own).not.toBe(token);
    expect(redis.set).toHaveBeenCalledTimes(2);
    expect(keys.size).toBe(0);
  });

  it('caps a nested confirmation wait at 1 s when waitMs is 0 instead of waiting a long outer TTL', async () => {
    realKeys();
    const fn = vi.fn(async () => 'never');
    await withSpaceLock('zero-wait', async () => {
      await expect(withGitSpaceLock('zero-wait', async () => 'ok', { waitMs: 0 })).resolves.toBe('ok');
      redis.eval.mockImplementationOnce(() => new Promise(() => {}));
      const started = performance.now();
      await expect(withGitSpaceLock('zero-wait', fn, { waitMs: 0 })).rejects.toMatchObject({ status: 503 });
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(2_500);
    }, { ttlMs: 5_000 });
    expect(fn).not.toHaveBeenCalled();
  });

  it('keeps sending interval renewals before expiry even when an earlier renewal reply stalls', async () => {
    const ends = new Map<string, { token: string; at: number }>();
    const alive = (key: string) => (ends.get(key)?.at ?? 0) > Date.now();
    redis.set.mockImplementation(async (key: string, token: string, _px: string, ttl: number) =>
      alive(key) ? null : (ends.set(key, { token, at: Date.now() + ttl }), 'OK'));
    const stalled = gate();
    let seen = 0;
    redis.eval.mockImplementation(async (...args: unknown[]) => {
      const [script, , key, token, ttl] = args as [string, number, string, string, number];
      if (script.includes('"pexpire"') && ++seen === 1) return stalled.wait.then(() => 0);
      if (!alive(key) || ends.get(key)!.token !== token) return 0;
      if (script.includes('"del"')) ends.delete(key);
      else ends.set(key, { token, at: Date.now() + ttl });
      return 1;
    });
    await withSpaceLock('stalled-renewal', async () => {
      await sleep(220);
      expect(renewals()).toBeGreaterThanOrEqual(2);
      expect(await redis.set('folio:lock:space:stalled-renewal', 'another process', 'PX', 150)).toBeNull();
      stalled.open();
    }, { ttlMs: 150 });
    expect(ends.size).toBe(0);
  });
});
