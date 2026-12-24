/**
 * Work the server does on behalf of an account after the request that started
 * it is over (assistant runs). Deactivating the account stops it, the same way
 * liveConnections.ts closes its sockets. A leaf module on purpose: auth/store.ts
 * calls it, and what registers here imports auth/store.ts.
 */
const work = new Map<string, Set<() => void>>();

/** Registers work of `userId`; `stop` must not throw. Returns the function that takes it off the list when the work is over. */
export function trackAccountWork(userId: string, stop: () => void): () => void {
  const entry = () => stop();
  const mine = work.get(userId) ?? new Set();
  mine.add(entry);
  work.set(userId, mine);
  return () => {
    mine.delete(entry);
    if (mine.size === 0 && work.get(userId) === mine) work.delete(userId);
  };
}

/** Stops everything running for this account. Returns how much. */
export function stopAccountWork(userId: string): number {
  const mine = [...(work.get(userId) ?? [])];
  work.delete(userId);
  for (const stop of mine) stop();
  return mine.length;
}
