/**
 * Pending user approvals of one run (in memory: a run lives on a single
 * instance). A request waits for the user's decision, expires into a denial
 * after `ttlMs`, and resolves as a denial when the run is cancelled.
 */
import { randomUUID } from 'node:crypto';

export type ApprovalDecision = 'allow' | 'deny';
export type ApprovalOutcome = { decision: ApprovalDecision; reason: 'user' | 'expired' | 'cancelled' };

export const APPROVAL_TTL_MS = 10 * 60_000;

export interface ApprovalRequested {
  approvalId: string;
  tool: string;
  argsPreview: string;
  /** The preview is cut: the user is not seeing all the arguments. */
  argsTruncated: boolean;
  /** ISO time after which an undecided request counts as denied. */
  expiresAt: string;
}

export interface ApprovalStoreOptions {
  ttlMs?: number;
  /** The run's cancel signal: pending requests resolve as denied. */
  signal?: AbortSignal;
  onRequested?: (request: ApprovalRequested) => void;
  onResolved?: (resolved: { approvalId: string; decision: ApprovalDecision }) => void;
}

export type DecideResult = 'ok' | 'not_found' | 'conflict';

export interface ApprovalStore {
  request(input: { tool: string; argsPreview: string; argsTruncated?: boolean }): Promise<ApprovalOutcome>;
  /** `not_found`: no such request in this run; `conflict`: already decided, expired or cancelled. */
  decide(approvalId: string, decision: ApprovalDecision): DecideResult;
  pendingCount(): number;
  /** The run is over (finished, failed, timed out, stopped): every pending request resolves as denied and later requests are denied at once. */
  close(): void;
}

interface Pending {
  settle: (outcome: ApprovalOutcome) => void;
}

export function createApprovalStore(options: ApprovalStoreOptions = {}): ApprovalStore {
  const ttlMs = options.ttlMs ?? APPROVAL_TTL_MS;
  const pending = new Map<string, Pending>();
  const closed = new Set<string>();
  let ended = false;

  const finish = (approvalId: string, outcome: ApprovalOutcome): void => {
    const entry = pending.get(approvalId);
    if (!entry) return;
    pending.delete(approvalId);
    closed.add(approvalId);
    entry.settle(outcome);
    options.onResolved?.({ approvalId, decision: outcome.decision });
  };

  const denyAll = (): void => {
    for (const approvalId of [...pending.keys()]) finish(approvalId, { decision: 'deny', reason: 'cancelled' });
  };
  options.signal?.addEventListener('abort', denyAll, { once: true });

  return {
    request({ tool, argsPreview, argsTruncated }) {
      const approvalId = randomUUID();
      if (ended || options.signal?.aborted) return Promise.resolve({ decision: 'deny', reason: 'cancelled' });
      return new Promise<ApprovalOutcome>((resolve) => {
        const timer = setTimeout(() => finish(approvalId, { decision: 'deny', reason: 'expired' }), ttlMs);
        timer.unref?.();
        pending.set(approvalId, {
          settle: (outcome) => {
            clearTimeout(timer);
            resolve(outcome);
          },
        });
        options.onRequested?.({ approvalId, tool, argsPreview, argsTruncated: argsTruncated === true, expiresAt: new Date(Date.now() + ttlMs).toISOString() });
      });
    },
    decide(approvalId, decision) {
      if (ended && !pending.has(approvalId)) return closed.has(approvalId) ? 'conflict' : 'not_found';
      if (pending.has(approvalId)) {
        finish(approvalId, { decision, reason: 'user' });
        return 'ok';
      }
      return closed.has(approvalId) ? 'conflict' : 'not_found';
    },
    pendingCount: () => pending.size,
    close() {
      ended = true;
      denyAll();
    },
  };
}
