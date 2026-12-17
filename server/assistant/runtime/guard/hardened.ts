/**
 * The hardened agent-loop layers of one run, composed from the small modules
 * in this folder. agentLoop.ts only calls these methods; for the native tier
 * none of it exists.
 */
import { detectPromptInjection } from './injection.js';
import { createLoopGuard, type LoopGuardOptions } from './loopGuard.js';
import { createSecretMasker, collectServerSecrets } from './secretMask.js';
import { INJECTION_WARNING, wrapToolResult } from './wrap.js';

export const APPROVAL_PREVIEW_MAX_CHARS = 2000;
export const DECLINED_TEXT = 'The user declined this action.';

/** Counters of what the hardened layers did in one run: numbers and tool names only, never content. */
export interface GuardDiagnostics {
  injectionHits: number;
  injectionTools: string[];
  loopHints: number;
  loopStops: number;
  redactions: number;
  approvalsAsked: number;
  approvalsDenied: number;
}

export interface Hardening {
  /** Agent mode only: delete tools wait for the user. */
  needsApproval(toolName: string): boolean;
  maskText(text: string): string;
  /** The arguments as the user sees them before approving: a summary of any list argument first, then the JSON, cut at APPROVAL_PREVIEW_MAX_CHARS (`truncated` says so). */
  argsPreview(args: unknown): { preview: string; truncated: boolean };
  /** Scans, loop-checks and wraps one tool result (already masked and size-capped by the loop); `stop` means tools must be switched off. */
  processResult(toolName: string, args: unknown, result: { content: string; isError: boolean }): { content: string; stop: boolean };
  /** Wraps a result that never ran the tool (a declined approval). */
  wrapDeclined(toolName: string): string;
  noteApproval(denied: boolean): void;
  diagnostics(): GuardDiagnostics;
}

export function isDeleteTool(toolName: string): boolean {
  return toolName.toLowerCase().includes('delete');
}

export interface HardeningOptions {
  runMode: 'ask' | 'agent';
  providerSecret?: string | null;
  serverSecrets?: string[];
  loopGuard?: LoopGuardOptions;
}

export function createHardening(options: HardeningOptions): Hardening {
  const masker = createSecretMasker([options.providerSecret, ...(options.serverSecrets ?? collectServerSecrets())]);
  const loopGuard = createLoopGuard(options.loopGuard);
  const diag: GuardDiagnostics = { injectionHits: 0, injectionTools: [], loopHints: 0, loopStops: 0, redactions: 0, approvalsAsked: 0, approvalsDenied: 0 };
  const mask = (text: string): string => {
    const masked = masker.mask(text);
    diag.redactions += masked.count;
    return masked.text;
  };

  return {
    needsApproval: (toolName) => options.runMode === 'agent' && isDeleteTool(toolName),
    maskText: mask,
    argsPreview(args) {
      let raw: string;
      try {
        raw = JSON.stringify(args) ?? '';
      } catch {
        raw = String(args);
      }
      const masked = mask(raw);
      // A long list (rowIds of a bulk delete) is cut by the limit below: say how long it really is, up front.
      const lists = args && typeof args === 'object' && !Array.isArray(args)
        ? Object.entries(args as Record<string, unknown>).filter(([, value]) => Array.isArray(value)).map(([key, value]) => `${key.slice(0, 60)}: ${(value as unknown[]).length} items`)
        : [];
      const summary = lists.length > 0 ? `${mask(lists.join(', '))}\n` : '';
      const room = Math.max(0, APPROVAL_PREVIEW_MAX_CHARS - summary.length);
      return { preview: `${summary}${masked.slice(0, room)}`, truncated: masked.length > room };
    },
    processResult(toolName, args, result) {
      const content = result.content;
      const injected = detectPromptInjection(content);
      if (injected) {
        diag.injectionHits += 1;
        if (!diag.injectionTools.includes(toolName) && diag.injectionTools.length < 20) diag.injectionTools.push(toolName);
      }
      const verdict = loopGuard.note(toolName, args, result.isError, content);
      if (verdict?.action === 'hint') diag.loopHints += 1;
      if (verdict?.action === 'stop') diag.loopStops += 1;
      return {
        content: wrapToolResult(toolName, content, { warning: injected ? INJECTION_WARNING : undefined, hint: verdict?.hint, isError: result.isError }),
        stop: verdict?.action === 'stop',
      };
    },
    wrapDeclined: (toolName) => wrapToolResult(toolName, DECLINED_TEXT, { isError: true }),
    noteApproval(denied) {
      diag.approvalsAsked += 1;
      if (denied) diag.approvalsDenied += 1;
    },
    diagnostics: () => ({ ...diag, injectionTools: [...diag.injectionTools] }),
  };
}
