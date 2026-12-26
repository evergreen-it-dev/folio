import { expect, it } from 'vitest';
import { withSpaceSavesPaused } from './collab.js';
import { withGitSpaceLock } from './db/redis.js';
import { withSpaceWrite } from './spaceWrites.js';

it('drains admitted writes and their nested work before the merge, independently per space', async () => {
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const writing = withSpaceWrite('a', async () => {
    await gate;
    await withSpaceWrite('a', async () => events.push('scan'));
  });
  const merging = withSpaceSavesPaused('a', async () => events.push('merge'));
  await expect(withSpaceWrite('a', async () => {})).rejects.toMatchObject({ status: 503 });
  await withSpaceWrite('b', async () => events.push('other'));
  release();
  await Promise.all([writing, merging]);
  expect(events).toEqual(['other', 'scan', 'merge']);
  await expect(withSpaceWrite('a', async () => 1)).resolves.toBe(1);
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
