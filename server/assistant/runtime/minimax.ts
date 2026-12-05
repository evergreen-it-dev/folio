/**
 * MiniMax through its OpenAI-compatible `chat/completions` endpoint, on top of openaiChat.ts. A key is a plain
 * Bearer token. Only the quirks live here: the `-thinking` virtual model id, `reasoning_split` and `thinking`
 * in the body, a call that succeeds at the HTTP level and carries the real error in `base_resp`, and a model
 * that sometimes stops with its answer inside the reasoning.
 */
import type { ChatModel, ChatModelSeed } from './agentLoop.js';
import type { ProviderKeyVerdict } from './common.js';
import { createChatStreamFilter, createOpenAiChatModel, redactSecret, type ChatCompletionPayload, type ChatStreamFilter } from './openaiChat.js';

const DEFAULT_BASE_URL = 'https://api.minimax.io/v1';
const THINKING_SUFFIX = '-thinking';
const VERIFY_MODEL = 'MiniMax-M3';
const VERIFY_TIMEOUT_MS = 20_000;
/** Codes of `base_resp.status_code` that mean the key itself is bad. */
const AUTH_STATUS_CODES = new Set([1004, 2049]);
/** Codes of `base_resp.status_code` that mean rate limits. */
const RATE_LIMIT_STATUS_CODES = new Set([1002, 1039, 2056]);

function minimaxBaseUrl(): string {
  return (process.env.MINIMAX_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

/** `MiniMax-M3-thinking` is a virtual id: the real model with thinking switched on. */
export function parseMinimaxModel(modelId: string): { model: string; thinking: boolean } {
  return modelId.endsWith(THINKING_SUFFIX) ? { model: modelId.slice(0, -THINKING_SUFFIX.length), thinking: true } : { model: modelId, thinking: false };
}

export type MinimaxStreamFilter = ChatStreamFilter;
export const createMinimaxStreamFilter = createChatStreamFilter;

function assertNoPayloadError(payload: ChatCompletionPayload, apiKey: string): void {
  const code = payload.base_resp?.status_code;
  if (!code) return;
  if (AUTH_STATUS_CODES.has(code)) throw new Error(`MiniMax rejected the API key (status ${code})`);
  if (RATE_LIMIT_STATUS_CODES.has(code)) throw new Error(`MiniMax rate limit reached (status ${code})`);
  throw new Error(`MiniMax error ${code}${payload.base_resp?.status_msg ? `: ${redactSecret(payload.base_resp.status_msg, apiKey)}` : ''}`);
}

/** The last non-empty line of the reasoning, for a model that stopped with its answer inside it. */
function answerFromReasoning(reasoning: string): string {
  return reasoning.split('\n').map((line) => line.trim()).filter(Boolean).at(-1) ?? '';
}

type ThinkingField = { type: 'enabled' | 'disabled' | 'adaptive' } | null;
/** What a model id was found to accept, for the life of the process: some models reject `disabled`, some any `thinking` field. */
const thinkingOverrides = new Map<string, ThinkingField>();

/** Test hook: forget what was learned about models. */
export function resetMinimaxThinkingMemory(): void {
  thinkingOverrides.clear();
}

function bodyWith(thinking: ThinkingField): Record<string, unknown> {
  return { reasoning_split: true, ...(thinking ? { thinking } : {}) };
}

export function createMinimaxChatModel(options: { apiKey: string; modelId: string; seed: ChatModelSeed }): ChatModel {
  const { model, thinking } = parseMinimaxModel(options.modelId);
  return createOpenAiChatModel({
    providerName: 'MiniMax',
    apiKey: options.apiKey,
    baseUrl: minimaxBaseUrl(),
    model,
    seed: options.seed,
    extraBody: bodyWith(thinkingOverrides.has(model) && !thinking ? thinkingOverrides.get(model)! : { type: thinking ? 'enabled' : 'disabled' }),
    adaptExtraBody: (detail) => {
      if (!/thinking|adaptive/i.test(detail)) return null;
      // Keep reasoning out of the answer as before: reasoning_split puts it into reasoning_content.
      const next: ThinkingField = /adaptive/i.test(detail) ? { type: 'adaptive' } : null;
      if (!thinking) thinkingOverrides.set(model, next);
      return bodyWith(next);
    },
    inspectPayload: (payload) => assertNoPayloadError(payload, options.apiKey),
    answerFromReasoning,
  });
}

/** A one-token request: the only check that proves the key reaches the model on every account type. */
export async function verifyMinimaxKey(apiKey: string): Promise<ProviderKeyVerdict> {
  try {
    const response = await fetch(`${minimaxBaseUrl()}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: VERIFY_MODEL, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) return 'rejected';
    if (response.status === 429) return 'ok';
    if (!response.ok) return 'unavailable';
    const payload = (await response.json().catch(() => ({}))) as ChatCompletionPayload;
    const code = payload.base_resp?.status_code;
    if (code && AUTH_STATUS_CODES.has(code)) return 'rejected';
    if (code && !RATE_LIMIT_STATUS_CODES.has(code)) return 'unavailable';
    return 'ok';
  } catch {
    return 'unavailable';
  }
}
