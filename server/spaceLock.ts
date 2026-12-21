import { pageSaving } from './errors.js';

interface Waiter {
  resolve: () => void;
  timer: NodeJS.Timeout;
}

// A space is held while it has an entry; the entry lists the callers waiting behind the holder.
const queues = new Map<string, Waiter[]>();

/**
 * Runs `fn` while no other caller holds `space` in this process, in arrival order.
 * A caller still waiting after `waitMs` fails with pageSaving() and never runs `fn`.
 */
export async function withLocalSpaceMutex<T>(space: string, fn: () => Promise<T>, waitMs = 5_000): Promise<T> {
  const waiters = queues.get(space);
  // Acquire before the first await, so two callers in the same tick cannot both see the space free.
  if (!waiters) queues.set(space, []);
  else if (waitMs <= 0) throw pageSaving();
  else {
    const deadline = Date.now() + waitMs;
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(pageSaving());
        }, waitMs),
      };
      waiter.timer.unref();
      waiters.push(waiter);
    });
    // The holder may release from a microtask before an overdue timer runs.
    if (Date.now() >= deadline) {
      release(space);
      throw pageSaving();
    }
  }
  try {
    return await fn();
  } finally {
    release(space);
  }
}

function release(space: string): void {
  const waiters = queues.get(space);
  const next = waiters?.shift();
  if (!next) {
    queues.delete(space);
    return;
  }
  // Hand the space over directly: it stays held, so no newcomer overtakes the queue.
  clearTimeout(next.timer);
  next.resolve();
}
