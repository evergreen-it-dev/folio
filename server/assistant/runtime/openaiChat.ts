/**
 * A generic OpenAI `chat/completions` ChatModel: OpenRouter, Ollama, vLLM, LM Studio, api.openai.com and
 * MiniMax (which wraps this in minimax.ts and adds its quirks) all speak this protocol.
 *
 * Tolerated on purpose, because servers differ: a missing tool-call id (`call_<turn>_<i>`) or index, arguments that are
 * not JSON, a server that ignores `stream` and answers with one JSON document, one that rejects
 * `stream_options` (retried once without it, so usage is simply missing), `reasoning_content` (shown as
 * thinking), `<think>` / `<tool_call>` markup that leaks into the text (hidden, even when a tag is split across
 * chunks), a `refusal` field, and a tool-call finish that is reported as `stop`.
 */
import type { ChatDelta, ChatModel, ChatModelSeed, ChatToolCall, ChatToolResult, ChatTurnRequest, ChatTurnResult, ChatUsage } from './agentLoop.js';
import { assertAllowedEndpoint, EndpointGuardError, type EndpointScope } from '../endpointGuard.js';
import { createGuardedFetch } from '../guardedFetch.js';
import type { ProviderKeyVerdict } from './common.js';

const MAX_ERROR_DETAIL_CHARS = 300;
const DEFAULT_CHUNK_IDLE_MS = 180_000;
const VERIFY_TIMEOUT_MS = 20_000;
/** A model list and the answer to a one-token test are read whole; the longest public model lists are below 1 MB. */
const MAX_CHECK_BYTES = 8 * 1024 * 1024;
/** What may wait for the end of its line in a stream. Tool arguments sent in one frame are the longest real lines. */
const MAX_SSE_BUFFER_CHARS = 8 * 1024 * 1024;

const HIDDEN_TAGS = [
  { open: '<think>', close: '</think>', reasoning: true },
  { open: '<minimax:tool_call>', close: '</minimax:tool_call>', reasoning: false },
  { open: '<tool_call>', close: '</tool_call>', reasoning: false },
] as const;

function partialSuffix(text: string, tag: string): number {
  for (let length = Math.min(tag.length - 1, text.length); length > 0; length -= 1) {
    if (text.endsWith(tag.slice(0, length))) return length;
  }
  return 0;
}

export interface ChatStreamFilter {
  /** Feed the next text chunk; returns the visible text and the reasoning found in it. */
  push: (chunk: string) => { text: string; reasoning: string };
  /** Text held back while waiting to see whether it starts a tag. An unclosed hidden block is dropped. */
  flush: () => string;
}

/** Removes hidden blocks from a text stream even when a tag is split across chunks; leading whitespace of the answer is dropped too. */
export function createChatStreamFilter(): ChatStreamFilter {
  let inside: (typeof HIDDEN_TAGS)[number] | null = null;
  let pending = '';
  let emitted = false;
  const leadingTrim = (text: string): string => {
    if (emitted) return text;
    const trimmed = text.replace(/^\s+/, '');
    if (trimmed) emitted = true;
    return trimmed;
  };
  return {
    push(chunk) {
      pending += chunk;
      let text = '';
      let reasoning = '';
      while (pending) {
        if (inside) {
          const end = pending.indexOf(inside.close);
          if (end >= 0) {
            if (inside.reasoning) reasoning += pending.slice(0, end);
            pending = pending.slice(end + inside.close.length);
            inside = null;
            continue;
          }
          const hold = partialSuffix(pending, inside.close);
          if (inside.reasoning) reasoning += pending.slice(0, pending.length - hold);
          pending = pending.slice(pending.length - hold);
          break;
        }
        let next: { index: number; tag: (typeof HIDDEN_TAGS)[number] } | null = null;
        for (const tag of HIDDEN_TAGS) {
          const index = pending.indexOf(tag.open);
          if (index >= 0 && (!next || index < next.index)) next = { index, tag };
        }
        if (next) {
          text += pending.slice(0, next.index);
          pending = pending.slice(next.index + next.tag.open.length);
          inside = next.tag;
          continue;
        }
        const hold = Math.max(...HIDDEN_TAGS.map((tag) => partialSuffix(pending, tag.open)));
        text += pending.slice(0, pending.length - hold);
        pending = pending.slice(pending.length - hold);
        break;
      }
      return { text: leadingTrim(text), reasoning };
    },
    flush() {
      const rest = inside ? '' : pending;
      pending = '';
      return leadingTrim(rest);
    },
  };
}

interface ToolCallFragment {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface ChoiceMessage {
  content?: string | null;
  reasoning_content?: string | null;
  refusal?: string | null;
  tool_calls?: ToolCallFragment[];
}

export interface ChatCompletionPayload {
  choices?: Array<{ delta?: ChoiceMessage; message?: ChoiceMessage; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | null;
  error?: { message?: string } | string;
  base_resp?: { status_code?: number; status_msg?: string };
}

export function redactSecret(text: string, apiKey: string): string {
  return (apiKey ? text.split(apiKey).join('[redacted]') : text).slice(0, MAX_ERROR_DETAIL_CHARS);
}

/** Maps a failure to a message safe to store: never the key, and only a short excerpt of what the server said. */
export function chatStatusError(name: string, status: number, detail: string, apiKey: string): Error {
  if (status === 401 || status === 403) return new Error(`${name} rejected the API key (HTTP ${status})`);
  if (status === 429) return new Error(`${name} rate limit reached (HTTP 429)`);
  if (status >= 500) return new Error(`${name} is unavailable (HTTP ${status})`);
  return new Error(`${name} returned HTTP ${status}${detail ? `: ${redactSecret(detail, apiKey)}` : ''}`);
}

/** One SSE line: the parsed frame, 'done' for [DONE], or null for anything else (comments, blank lines, a malformed frame). */
function parseSseLine(rawLine: string): ChatCompletionPayload | 'done' | null {
  const line = rawLine.replace(/\r$/, '');
  if (!line.startsWith('data:')) return null;
  const data = line.slice('data:'.length).trim();
  if (data === '[DONE]') return 'done';
  if (!data) return null;
  try {
    return JSON.parse(data) as ChatCompletionPayload;
  } catch {
    return null; // a malformed frame is skipped, the stream goes on
  }
}

/** `state.done` is set when the server sent [DONE]. A chunk that does not arrive within `idleMs` ends the stream with an error. */
export async function* readSsePayloads(body: ReadableStream<Uint8Array>, idleMs: number, name: string, state: { done: boolean }): AsyncGenerator<ChatCompletionPayload> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      const idle = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${name} stopped responding`)), idleMs);
      });
      let chunk: Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;
      try {
        chunk = await Promise.race([reader.read(), idle]);
      } finally {
        clearTimeout(timer);
      }
      if (chunk.done) {
        // The last frame may come without a trailing newline.
        buffer += decoder.decode();
        const last = parseSseLine(buffer);
        if (last === 'done') state.done = true;
        else if (last) yield last;
        return;
      }
      const text = decoder.decode(chunk.value, { stream: true });
      buffer += text;
      if (buffer.length > MAX_SSE_BUFFER_CHARS) throw new Error(`${name} sent a line that is too long`);
      // Searching the whole buffer again for every chunk of one long line takes quadratic time.
      if (!text.includes('\n')) continue;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        const parsed = parseSseLine(line);
        if (parsed === 'done') {
          state.done = true;
          return;
        }
        if (parsed) yield parsed;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
}

interface AccumulatedToolCall {
  id: string;
  name: string;
  args: string;
}

export interface OpenAiChatOptions {
  /** How errors name the server: `MiniMax`, `The OpenAI-compatible server`. */
  providerName: string;
  apiKey: string;
  /** Without a trailing slash; `/chat/completions` is appended. */
  baseUrl: string;
  /** The model id exactly as the server knows it. */
  model: string;
  seed: ChatModelSeed;
  /** Extra body fields (MiniMax: `reasoning_split`, `thinking`). */
  extraBody?: Record<string, unknown>;
  /** A 400 whose text the server gave: returns a replacement for `extraBody` to retry once with, or null when the 400 is not about those fields. */
  adaptExtraBody?: (detail: string, current: Record<string, unknown> | undefined) => Record<string, unknown> | null;
  /** Runs before every request; throws to refuse it (the URL guard). */
  beforeRequest?: () => Promise<void>;
  /** Called with every payload; throws for an error the server reports inside a 200 answer. */
  inspectPayload?: (payload: ChatCompletionPayload) => void;
  /** The text to show when a turn ended with reasoning only. */
  answerFromReasoning?: (reasoning: string) => string;
  /** Idle limit between two chunks of a stream. */
  chunkIdleMs?: number;
  /** Defaults to the global fetch at call time. */
  fetchImpl?: typeof fetch;
}

function chatCompletionsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
}

function toUsage(usage: ChatCompletionPayload['usage']): ChatUsage | undefined {
  if (!usage) return undefined;
  return {
    inputTokens: usage.prompt_tokens ?? 0,
    outputTokens: usage.completion_tokens ?? 0,
    cacheReadTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
  };
}

export function createOpenAiChatModel(options: OpenAiChatOptions): ChatModel {
  const { apiKey, seed, providerName } = options;
  const tools = seed.tools.map((tool) => ({
    type: 'function' as const,
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }));
  const messages: ChatMessage[] = [
    { role: 'system', content: [seed.system.stable, seed.system.volatile].filter(Boolean).join('\n\n') },
    ...seed.history.map((row) => ({ role: row.role, content: row.content })),
    { role: 'user', content: seed.userMessage },
  ];
  let includeUsage = true;
  let extraBody = options.extraBody;
  // Tool-call ids are unique per run: a server that sends none gets `call_<turn>_<index>`, never the same id twice.
  let turnNumber = 0;

  const headers = (): Record<string, string> => ({ 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) });

  const request = async (toolsEnabled: boolean, signal: AbortSignal): Promise<Response> => {
    const doFetch = options.fetchImpl ?? fetch;
    const send = async (withUsage: boolean): Promise<Response> => {
      await options.beforeRequest?.();
      return doFetch(chatCompletionsUrl(options.baseUrl), {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({
          model: options.model,
          messages,
          stream: true,
          ...(withUsage ? { stream_options: { include_usage: true } } : {}),
          ...extraBody,
          ...(toolsEnabled && tools.length > 0 ? { tools, tool_choice: 'auto' } : {}),
        }),
        signal,
        redirect: 'error',
      });
    };
    let adapted = false;
    let response = await send(includeUsage);
    while (response.status === 400) {
      const detail = await response.text().catch(() => '');
      if (includeUsage && /stream_options/i.test(detail)) {
        includeUsage = false;
      } else {
        const next = adapted ? null : options.adaptExtraBody?.(detail, extraBody);
        if (!next) throw chatStatusError(providerName, 400, detail, apiKey);
        adapted = true;
        extraBody = next;
      }
      response = await send(includeUsage);
    }
    return response;
  };

  const streamTurn = async ({ toolsEnabled, signal, onDelta }: ChatTurnRequest): Promise<ChatTurnResult> => {
    turnNumber += 1;
    const response = await request(toolsEnabled, signal);
    if (!response.ok) throw chatStatusError(providerName, response.status, await response.text().catch(() => ''), apiKey);
    if (!response.body) throw new Error(`${providerName} returned an empty body`);

    const filter = createChatStreamFilter();
    let visible = '';
    let reasoning = '';
    let refusal = '';
    let finishReason: string | null = null;
    let usage: ChatUsage | undefined;
    const calls = new Map<number, AccumulatedToolCall>();
    const showText = (text: string): void => {
      if (!text) return;
      visible += text;
      onDelta({ type: 'text', text });
    };
    const showReasoning = (text: string): void => {
      if (!text) return;
      reasoning += text;
      onDelta({ type: 'thinking', text });
    };
    const emitToolArgs = (call: AccumulatedToolCall): ChatDelta => ({ type: 'tool-args', callId: call.id || null, name: call.name, args: call.args });

    const handle = (payload: ChatCompletionPayload): void => {
      options.inspectPayload?.(payload);
      const errorText = typeof payload.error === 'string' ? payload.error : payload.error?.message;
      if (errorText) throw new Error(`${providerName} error: ${redactSecret(errorText, apiKey)}`);
      const parsedUsage = toUsage(payload.usage);
      if (parsedUsage) usage = parsedUsage;
      const choice = payload.choices?.[0];
      if (!choice) return;
      // A non-streamed answer carries `message` where a stream carries `delta`.
      const part = choice.delta ?? choice.message;
      if (part?.reasoning_content) showReasoning(part.reasoning_content);
      if (part?.refusal) refusal += part.refusal;
      if (part?.content) {
        const split = filter.push(part.content);
        showReasoning(split.reasoning);
        showText(split.text);
      }
      for (const fragment of part?.tool_calls ?? []) {
        // A fragment without an index that carries no id or name continues the last call.
        const continues = fragment.index === undefined && !fragment.id && !fragment.function?.name && calls.size > 0;
        const index = fragment.index ?? (continues ? calls.size - 1 : calls.size);
        const call = calls.get(index) ?? { id: '', name: '', args: '' };
        if (fragment.id) call.id = fragment.id;
        if (fragment.function?.name) call.name = fragment.function.name;
        if (fragment.function?.arguments) call.args += fragment.function.arguments;
        calls.set(index, call);
        if (call.name) onDelta(emitToolArgs(call));
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    };

    const state = { done: false };
    if ((response.headers.get('content-type') ?? '').includes('application/json')) {
      handle((await response.json()) as ChatCompletionPayload);
      state.done = true;
    } else {
      for await (const payload of readSsePayloads(response.body, options.chunkIdleMs ?? DEFAULT_CHUNK_IDLE_MS, providerName, state)) handle(payload);
    }
    showText(filter.flush());

    const ordered = [...calls.entries()].sort(([left], [right]) => left - right).map(([, call]) => call).filter((call) => call.name);
    // A stream that just stops (a dropped connection) is not a finished answer; [DONE] counts as finished.
    if (!finishReason && !state.done) throw new Error(`${providerName} ended the response before it was complete`);
    if (finishReason === 'length') return { stop: 'max_tokens', toolCalls: [], usage };
    if (finishReason === 'content_filter' || (refusal && ordered.length === 0 && !visible)) return { stop: 'refusal', toolCalls: [], usage };

    if (ordered.length === 0) {
      if (!visible && options.answerFromReasoning) showText(options.answerFromReasoning(reasoning));
      return { stop: 'end', toolCalls: [], usage };
    }

    const toolCalls: ChatToolCall[] = ordered.map((call, index) => {
      const id = call.id || `call_${turnNumber}_${index}`;
      call.id = id;
      if (!call.args.trim()) return { id, name: call.name, input: {} };
      try {
        return { id, name: call.name, input: JSON.parse(call.args) as unknown };
      } catch {
        return { id, name: call.name, input: {}, invalid: JSON.stringify({ INVALID_JSON: call.args.slice(0, 2_000) }) };
      }
    });
    messages.push({
      role: 'assistant',
      content: visible,
      tool_calls: ordered.map((call, index) => ({
        id: call.id,
        type: 'function',
        // Arguments that could not be parsed go back as an empty object: the error result says what was wrong.
        function: { name: call.name, arguments: toolCalls[index]?.invalid ? '{}' : call.args || '{}' },
      })),
    });
    return { stop: 'tool_calls', toolCalls, usage };
  };

  return {
    streamTurn,
    addToolResults(results: ChatToolResult[], notice?: string) {
      for (const result of results) messages.push({ role: 'tool', tool_call_id: result.callId, content: result.content });
      if (notice) messages.push({ role: 'user', content: notice });
    },
  };
}

export interface OpenAiEndpoint {
  baseUrl: string;
  scope: EndpointScope;
}

/** A chat model for an OpenAI-compatible server the user configured: the URL guard runs before every request. */
export function createOpenAiCompatChatModel(options: { baseUrl: string; apiKey: string; modelId: string; seed: ChatModelSeed; scope: EndpointScope; fetchImpl?: typeof fetch }): ChatModel {
  // The connection itself is pinned to checked addresses (guardedFetch), not only the check before it.
  return createOpenAiChatModel({
    providerName: 'The OpenAI-compatible server',
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    model: options.modelId,
    seed: options.seed,
    fetchImpl: options.fetchImpl ?? createGuardedFetch(options.scope),
    beforeRequest: async () => {
      await assertAllowedEndpoint(options.baseUrl, options.scope);
    },
  });
}

/** Verdict of the check of an OpenAI-compatible server: `model_missing` is a 404 for the model (or a wrong base URL). */
export type OpenAiCheckVerdict = ProviderKeyVerdict | 'model_missing' | 'refused';

/** A one-token request with the first model: proves the URL, the key and the model together. */
export async function verifyOpenAiCompatServer(endpoint: OpenAiEndpoint & { apiKey: string; model: string }, fetchImpl: typeof fetch = createGuardedFetch(endpoint.scope, { maxBytes: MAX_CHECK_BYTES })): Promise<{ verdict: OpenAiCheckVerdict; message?: string }> {
  try {
    await assertAllowedEndpoint(endpoint.baseUrl, endpoint.scope);
  } catch (error) {
    if (error instanceof EndpointGuardError) return { verdict: 'refused', message: error.message };
    throw error;
  }
  const ping = (limit: 'max_tokens' | 'max_completion_tokens'): Promise<Response> =>
    fetchImpl(chatCompletionsUrl(endpoint.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}) },
      body: JSON.stringify({ model: endpoint.model, messages: [{ role: 'user', content: 'ping' }], [limit]: 1, stream: false }),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      redirect: 'error',
    });
  try {
    let response = await ping('max_tokens');
    let detail = '';
    // Reasoning models (o-series, gpt-5) reject `max_tokens`: ask once more with `max_completion_tokens`.
    if (response.status === 400) {
      detail = await response.text().catch(() => '');
      if (/max_tokens|max_completion_tokens|unsupported (parameter|value)|temperature/i.test(detail)) {
        response = await ping('max_completion_tokens');
        detail = response.status === 400 ? await response.text().catch(() => '') : '';
      }
    }
    if (response.status === 401 || response.status === 403) return { verdict: 'rejected' };
    if (response.status === 404) return { verdict: 'model_missing', message: `The server answered 404 for the model "${endpoint.model}" - check the model id and that the base URL ends where /chat/completions starts (usually /v1)` };
    if (response.status === 429) return { verdict: 'ok' };
    if (response.status === 400) {
      // The server answered, so the address and the key work; what it dislikes is the request. Say what it said (redacted, short).
      const said = redactSecret(detail.replace(/\s+/g, ' ').trim(), endpoint.apiKey).slice(0, 300);
      if (/model/i.test(said) && /not (found|exist|supported|available)|unknown|invalid|does not|no such/i.test(said)) return { verdict: 'model_missing', message: `The server does not accept the model "${endpoint.model}": ${said}` };
      return { verdict: 'ok', message: said ? `The server is reachable but answered the test request with an error: ${said}` : 'The server is reachable but answered the test request with an error' };
    }
    if (!response.ok) return { verdict: 'unavailable' };
    return { verdict: 'ok' };
  } catch (error) {
    // The connect-time address check refused it (the name now resolves somewhere it may not).
    if (error instanceof EndpointGuardError) return { verdict: 'refused', message: error.message };
    return { verdict: 'unavailable' };
  }
}

/** GET {baseUrl}/models: the ids the server offers, for the "load models" button. */
export async function listOpenAiCompatModels(endpoint: OpenAiEndpoint & { apiKey: string }, fetchImpl: typeof fetch = createGuardedFetch(endpoint.scope, { maxBytes: MAX_CHECK_BYTES })): Promise<string[]> {
  await assertAllowedEndpoint(endpoint.baseUrl, endpoint.scope);
  const response = await fetchImpl(`${endpoint.baseUrl.replace(/\/+$/, '')}/models`, {
    method: 'GET',
    headers: { accept: 'application/json', ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}) },
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
  });
  if (response.status === 401 || response.status === 403) throw new Error('The server rejected the API key');
  if (!response.ok) throw new Error(`The server answered HTTP ${response.status} for the model list`);
  const payload = (await response.json().catch(() => null)) as { data?: Array<{ id?: unknown }> } | null;
  const ids = (payload?.data ?? []).map((item) => (typeof item.id === 'string' ? item.id.trim() : '')).filter((id) => id && !/\s/.test(id) && id.length <= 200);
  return [...new Set(ids)].sort((left, right) => left.localeCompare(right)).slice(0, 500);
}
