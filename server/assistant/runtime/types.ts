import type { AssistantKeySource, AssistantProviderId } from '../../../shared/contracts.js';
import type { EndpointScope } from '../endpointGuard.js';
import type { RunAssistantInput as CursorRunInput } from '../cursorRuntime.js';
import type { GuardDiagnostics } from './guard/hardened.js';
import type { ApprovalDecision } from './guard/approvals.js';

/** Which provider, model and credential one run uses (providerRouting.ts). */
export interface AssistantRoute {
  provider: AssistantProviderId;
  /** The model id as the provider knows it, without the `<provider>:` prefix. `auto` is Cursor only. */
  modelId: string;
  /** Decrypted credential. Server-side only: never logged, never in an HTTP response or an error. */
  secret: string;
  source: Exclude<AssistantKeySource, 'none'>;
  keyName: string | null;
  /** `openai` only: the server this run talks to, and the level its credential came from (the URL policy). */
  baseUrl?: string;
  /** The host of `baseUrl`, safe to show to the user. */
  endpointHost?: string;
  scope?: EndpointScope;
}

/**
 * Input of runAssistant: the Cursor runtime's input with `route` in place of
 * `apiKey`. `onRun` and `onEvent` are Cursor SDK objects and only fire there;
 * the other runtimes are stopped through `signal`.
 */
export interface RunAssistantInput extends Omit<CursorRunInput, 'apiKey'> {
  route: AssistantRoute;
  /** Hardened runs, Agent mode: ask the user before a delete tool runs and wait (runs.ts). */
  requestApproval?: (request: { tool: string; argsPreview: string; argsTruncated?: boolean }) => Promise<{ decision: ApprovalDecision }>;
  /** Hardened runs: what the guard layers did, reported when the loop ends (goes to ai_runs.timing). */
  onGuard?: (diagnostics: GuardDiagnostics) => void;
}
