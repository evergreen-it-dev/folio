import { describe, expect, it } from 'vitest';
import { PodRegistry } from './registry.js';

describe('PodRegistry', () => {
  it('runs every disposer once, isolates failures and ends empty', async () => {
    const r = new PodRegistry();
    const ran: string[] = [];
    r.register('a', () => void ran.push('a'));
    r.register('b', () => {
      throw new Error('boom');
    });
    r.register('c', async () => {
      await new Promise((res) => setTimeout(res, 5));
      ran.push('c');
    });
    r.register('a', () => void ran.push('a2')); // same id replaces
    const errors: string[] = [];
    await r.drainAll(1_000, (m) => errors.push(m));
    expect(ran.sort()).toEqual(['a2', 'c']);
    expect(errors).toHaveLength(1);
    expect(r.size).toBe(0);
    await r.drainAll();
    expect(ran).toHaveLength(2);
  });

  it('a hung async disposer does not hold the drain past its bound, and late registrations are dropped', async () => {
    const r = new PodRegistry();
    r.register('hang', () => new Promise<void>(() => {}));
    r.register('sneaky', () => r.register('late', () => {}));
    const logs: string[] = [];
    const t0 = performance.now();
    await r.drainAll(50, (m) => logs.push(m));
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(r.size).toBe(0);
    expect(logs.some((m) => m.includes('not empty'))).toBe(true);
  });
});
