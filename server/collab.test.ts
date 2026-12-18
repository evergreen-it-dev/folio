import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDebouncedWriter } from './collab.js';

describe('createDebouncedWriter', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('collapses repeated schedule() calls into a single run after the debounce window', async () => {
    let calls = 0;
    const writer = createDebouncedWriter(() => {
      calls++;
    }, 800);

    writer.schedule();
    vi.advanceTimersByTime(300);
    writer.schedule(); // each call resets the timer
    vi.advanceTimersByTime(300);
    writer.schedule();
    vi.advanceTimersByTime(799);
    expect(calls).toBe(0); // still within the window since the last schedule()

    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(1);
  });

  it('flush() cancels the pending timer and runs immediately, without a later double-fire', async () => {
    let calls = 0;
    const writer = createDebouncedWriter(() => {
      calls++;
    }, 800);

    writer.schedule();
    await writer.flush();
    expect(calls).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toBe(1); // the original timer must not have survived flush()
  });

  it('flush() with nothing scheduled still runs the writer once', async () => {
    let calls = 0;
    const writer = createDebouncedWriter(() => {
      calls++;
    }, 800);

    await writer.flush();
    expect(calls).toBe(1);
  });

  it('settle() runs a pending write now, waits for one already running, and writes nothing when idle', async () => {
    let calls = 0;
    let release: () => void = () => {};
    const writer = createDebouncedWriter(async () => {
      calls++;
      await new Promise<void>((r) => (release = r));
    }, 800);

    await writer.settle();
    expect(calls).toBe(0); // idle: unlike flush(), no write at all

    writer.schedule();
    const settled = writer.settle();
    await Promise.resolve();
    expect(calls).toBe(1); // the pending write ran without waiting out the debounce
    release();
    await settled;

    writer.schedule();
    await vi.advanceTimersByTimeAsync(800); // the timer fires; that write is now in flight
    expect(calls).toBe(2);
    let done = false;
    const waiting = writer.settle().then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    release();
    await waiting;
    expect(calls).toBe(2);
  });

  it('awaits an async writer function', async () => {
    const order: string[] = [];
    const writer = createDebouncedWriter(async () => {
      order.push('start');
      await Promise.resolve();
      order.push('end');
    }, 100);

    await writer.flush();
    expect(order).toEqual(['start', 'end']);
  });
  describe('single flight', () => {
    /** An async writer whose runs end only when the test releases them, counting overlap. */
    function gatedWriter(failRun?: number) {
      let calls = 0;
      let active = 0;
      let maxActive = 0;
      const releases: Array<() => void> = [];
      const writer = createDebouncedWriter(async () => {
        const n = ++calls;
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          await new Promise<void>((r) => releases.push(r));
          if (n === failRun) throw new Error('disk full');
        } finally {
          active--;
        }
      }, 800);
      return {
        writer,
        calls: () => calls,
        maxActive: () => maxActive,
        release: async () => {
          releases.shift()?.();
          await vi.advanceTimersByTimeAsync(0);
        },
      };
    }

    it('a flush during a run waits for it, then runs exactly once more and resolves after that run', async () => {
      const w = gatedWriter();
      const first = w.writer.flush();
      let flushed = false;
      const second = w.writer.flush().then(() => (flushed = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(w.calls()).toBe(1);

      await w.release();
      await first;
      expect(w.calls()).toBe(2);
      expect(flushed).toBe(false);

      await w.release();
      await second;
      expect(flushed).toBe(true);
      expect(w.calls()).toBe(2);
      expect(w.maxActive()).toBe(1);
    });

    it('a timer firing during a run starts no second run until the first ends, then exactly one', async () => {
      const w = gatedWriter();
      const first = w.writer.flush();
      w.writer.schedule();
      await vi.advanceTimersByTimeAsync(800);
      expect(w.calls()).toBe(1);

      await w.release();
      await first;
      expect(w.calls()).toBe(2);
      await w.release();
      await vi.advanceTimersByTimeAsync(1000);
      expect(w.calls()).toBe(2);
      expect(w.maxActive()).toBe(1);
    });

    it('several requests during a run coalesce into one follow-up', async () => {
      const w = gatedWriter();
      void w.writer.flush();
      const waits = [w.writer.flush(), w.writer.flush()];
      w.writer.schedule();
      await vi.advanceTimersByTimeAsync(800);
      waits.push(w.writer.flush());

      await w.release();
      await w.release();
      await Promise.all(waits);
      await vi.advanceTimersByTimeAsync(1000);
      expect(w.calls()).toBe(2);
      expect(w.maxActive()).toBe(1);
    });

    it('settle() waits for the run in flight and its follow-up, and runs nothing once idle', async () => {
      const w = gatedWriter();
      void w.writer.flush();
      void w.writer.flush();
      let settled = false;
      const settling = w.writer.settle().then(() => (settled = true));

      await w.release();
      expect(w.calls()).toBe(2);
      expect(settled).toBe(false);
      await w.release();
      await settling;
      expect(settled).toBe(true);

      await w.writer.settle();
      expect(w.calls()).toBe(2);
      expect(w.maxActive()).toBe(1);
    });

    it('cancel() during a run drops the follow-up, and a flush waiting on it resolves when the run ends', async () => {
      const w = gatedWriter();
      const first = w.writer.flush();
      let flushed = false;
      const waiting = w.writer.flush().then(() => (flushed = true));
      w.writer.cancel();

      await w.release();
      await first;
      await waiting;
      expect(flushed).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      expect(w.calls()).toBe(1);
    });

    it('a rejected run reaches its flush caller and does not block the next run', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const w = gatedWriter(1);
        const first = w.writer.flush();
        const firstResult = first.catch((err: Error) => err.message);
        const second = w.writer.flush();
        await w.release();
        expect(await firstResult).toBe('disk full');
        expect(w.calls()).toBe(2);
        await w.release();
        await second;

        // The timer path logs a failure instead of rejecting into nowhere.
        const timed = gatedWriter(1);
        timed.writer.schedule();
        await vi.advanceTimersByTimeAsync(800);
        await timed.release();
        expect(errors).toHaveBeenCalledWith('[collab] debounced write failed:', expect.any(Error));
        const next = timed.writer.flush();
        await timed.release();
        await next;
        expect(timed.calls()).toBe(2);
      } finally {
        errors.mockRestore();
      }
    });
  });
});
