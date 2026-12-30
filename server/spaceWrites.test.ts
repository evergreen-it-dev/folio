import { expect, it, vi } from 'vitest';
import { withSpaceSavesPaused } from './collab.js';
import { withGitSpaceLock } from './db/redis.js';
import * as cluster from './cluster/index.js';
import { abortPausedSpaceWaits, withSpaceWrite } from './spaceWrites.js';

it('drains admitted writes and their nested work before the merge, independently per space', async () => {
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const writing = withSpaceWrite('a', async () => {
    await gate;
    await withSpaceWrite('a', async () => events.push('scan'));
  });
  const merging = withSpaceSavesPaused('a', async () => events.push('merge'));
  await expect(withSpaceWrite('a', async () => {}, { waitMs: 20 })).rejects.toMatchObject({ status: 503 });
  await withSpaceWrite('b', async () => events.push('other'));
  release();
  await Promise.all([writing, merging]);
  expect(events).toEqual(['other', 'scan', 'merge']);
  await expect(withSpaceWrite('a', async () => 1)).resolves.toBe(1);
});

it('waits briefly for a pause to end and runs the write once the merge finishes', async () => {
  const events: string[] = [];
  let endMerge!: () => void;
  const mergeGate = new Promise<void>((resolve) => { endMerge = resolve; });
  const merging = withSpaceSavesPaused('wait-ok', async () => {
    events.push('merge-start');
    await mergeGate;
    events.push('merge-end');
  });
  // Let pauseSpaceWrites activate before the writer arrives.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const writing = withSpaceWrite('wait-ok', async () => {
    events.push('write');
    return 'done';
  }, { waitMs: 500 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(events).toEqual(['merge-start']);
  endMerge();
  await merging;
  await expect(writing).resolves.toBe('done');
  expect(events).toEqual(['merge-start', 'merge-end', 'write']);
});

it('gives up with 503 when a pause outlasts waitMs without running the write', async () => {
  let endMerge!: () => void;
  const mergeGate = new Promise<void>((resolve) => { endMerge = resolve; });
  const merging = withSpaceSavesPaused('wait-timeout', () => mergeGate);
  const fn = vi.fn(async () => 'never');
  const started = Date.now();
  await expect(withSpaceWrite('wait-timeout', fn, { waitMs: 50 })).rejects.toMatchObject({ status: 503 });
  expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  expect(fn).not.toHaveBeenCalled();
  endMerge();
  await merging;
});

it('fails immediately without waiting when the cluster lease is not held', async () => {
  const clusterSpy = vi.spyOn(cluster, 'isClusterMode').mockReturnValue(true);
  const leaseSpy = vi.spyOn(cluster, 'getHeldLease').mockReturnValue(null);
  let endMerge!: () => void;
  const mergeGate = new Promise<void>((resolve) => { endMerge = resolve; });
  const merging = withSpaceSavesPaused('wait-lease', () => mergeGate);
  try {
    const started = Date.now();
    await expect(withSpaceWrite('wait-lease', async () => 'never', { waitMs: 2_000 })).rejects.toMatchObject({ status: 503 });
    expect(Date.now() - started).toBeLessThan(200);
  } finally {
    clusterSpy.mockRestore();
    leaseSpy.mockRestore();
    endMerge();
    await merging;
  }
});

it('wakes up and fails immediately when the cluster lease is lost mid-wait', async () => {
  let held = true;
  const clusterSpy = vi.spyOn(cluster, 'isClusterMode').mockReturnValue(true);
  const leaseSpy = vi.spyOn(cluster, 'getHeldLease').mockImplementation(() => (held ? { podId: 'p1', term: 1n, generation: 1 } : null));
  let endMerge!: () => void;
  const mergeGate = new Promise<void>((resolve) => { endMerge = resolve; });
  const merging = withSpaceSavesPaused('wait-lease-mid', () => mergeGate);
  try {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const started = Date.now();
    const pending = withSpaceWrite('wait-lease-mid', async () => 'never', { waitMs: 2_000 });
    setTimeout(() => {
      held = false;
      abortPausedSpaceWaits();
    }, 30);
    await expect(pending).rejects.toMatchObject({ status: 503 });
    expect(Date.now() - started).toBeLessThan(300);
  } finally {
    clusterSpy.mockRestore();
    leaseSpy.mockRestore();
    endMerge();
    await merging;
  }
});

it('serializes Git operations even without Redis and releases the next after failure', async () => {
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const first = withGitSpaceLock('a', async () => {
    events.push('first');
    await gate;
    events.push('failed');
    throw new Error('test');
  });
  const second = withGitSpaceLock('a', async () => events.push('second'));
  await withGitSpaceLock('b', async () => events.push('other'));
  release();
  await expect(first).rejects.toThrow('test');
  await second;
  // Two spaces promise no order between them: only that 'b' did not wait for 'a'.
  expect(events.filter((e) => e !== 'other')).toEqual(['first', 'failed', 'second']);
  expect(events.indexOf('other')).toBeLessThan(events.indexOf('failed'));
});

it('pauses and drains other active writes when called from inside withSpaceWrite without deadlocking', async () => {
  const events: string[] = [];
  let releaseSibling!: () => void;
  const siblingGate = new Promise<void>((resolve) => { releaseSibling = resolve; });
  let pauseStarted!: () => void;
  const onPauseStarted = new Promise<void>((resolve) => { pauseStarted = resolve; });
  const sibling = withSpaceWrite('nested-pause', async () => {
    events.push('sibling-start');
    await siblingGate;
    events.push('sibling-end');
  });
  const caller = withSpaceWrite('nested-pause', async () => {
    const pausing = withSpaceSavesPaused('nested-pause', async () => {
      events.push('paused-body');
    });
    pauseStarted();
    await pausing;
  });
  await onPauseStarted;
  await expect(withSpaceWrite('nested-pause', async () => events.push('blocked'), { waitMs: 20 })).rejects.toMatchObject({ status: 503 });
  releaseSibling();
  await Promise.all([sibling, caller]);
  expect(events).toEqual(['sibling-start', 'sibling-end', 'paused-body']);
});
