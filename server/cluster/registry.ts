/**
 * Every resource a pod holds only while it owns the instance lease (timers, rooms, sockets, runs), keyed by id.
 * fencePod and the handover drain empty it; nothing a fenced pod started may outlive the fence.
 */
export type Disposer = () => void | Promise<void>;

export class PodRegistry {
  private readonly disposers = new Map<string, Disposer>();

  register(id: string, dispose: Disposer): void {
    this.disposers.set(id, dispose);
  }

  unregister(id: string): void {
    this.disposers.delete(id);
  }

  /** Runs and removes one registered disposer immediately (e.g. stopping the sweeper at drain step 2). */
  async dispose(id: string): Promise<void> {
    const fn = this.disposers.get(id);
    if (!fn) return;
    this.disposers.delete(id);
    try {
      await fn();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[cluster] disposer ${id} failed:`, err);
    }
  }

  has(id: string): boolean {
    return this.disposers.has(id);
  }

  get size(): number {
    return this.disposers.size;
  }

  /**
   * Runs every disposer, in registration order, each isolated from the others' failures. Synchronous parts run before
   * the first await, so a fence stops every timer at once; async parts are awaited together, bounded by `timeoutMs`.
   */
  async drainAll(timeoutMs = 5_000, log: (msg: string, err: unknown) => void = (m, e) => console.error(m, e)): Promise<void> {
    const entries = [...this.disposers];
    this.disposers.clear();
    const pending: Promise<void>[] = [];
    for (const [id, dispose] of entries) {
      try {
        const r = dispose();
        if (r && typeof (r as Promise<void>).then === 'function') pending.push((r as Promise<void>).catch((err) => log(`[cluster] disposer ${id} failed:`, err)));
      } catch (err) {
        log(`[cluster] disposer ${id} failed:`, err);
      }
    }
    if (pending.length > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([Promise.all(pending), new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)))]);
      clearTimeout(timer);
    }
    // A disposer that registered something new while draining is a bug: drop it rather than leak it past the fence.
    if (this.disposers.size !== 0) {
      log('[cluster] registry not empty after drain:', [...this.disposers.keys()]);
      this.disposers.clear();
    }
  }
}
