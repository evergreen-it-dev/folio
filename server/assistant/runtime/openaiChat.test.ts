import { describe, expect, it } from 'vitest';
import type { ChatDelta, ChatModelSeed } from './agentLoop.js';
import { createOpenAiChatModel, createOpenAiCompatChatModel, listOpenAiCompatModels, readSsePayloads, verifyOpenAiCompatServer } from './openaiChat.js';

const seed: ChatModelSeed = {
  system: { stable: 'system', volatile: '' },
  history: [],
  userMessage: 'hello',
  tools: [{ name: 'read_page', description: 'Reads a page', inputSchema: { type: 'object', properties: {} } }],
};

const encoder = new TextEncoder();

function sse(frames: Array<object | '[DONE]'>, init: { status?: number } = {}): Response {
  const text = frames.map((frame) => `data: ${frame === '[DONE]' ? frame : JSON.stringify(frame)}\n\n`).join('');
  return new Response(new ReadableStream({ start: (controller) => { controller.enqueue(encoder.encode(text)); controller.close(); } }), {
    status: init.status ?? 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

type Call = { url: string; init: RequestInit; body: Record<string, unknown> };

function fakeFetch(responses: Array<Response | (() => Response)>): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, body: (init.body ? JSON.parse(String(init.body)) : {}) as Record<string, unknown> });
    const next = responses[calls.length - 1];
    if (!next) throw new Error('unexpected request');
    return typeof next === 'function' ? next() : next;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

async function turn(fetchImpl: typeof fetch, extra: Partial<Parameters<typeof createOpenAiChatModel>[0]> = {}) {
  const model = createOpenAiChatModel({ providerName: 'Test server', apiKey: 'sk-secret', baseUrl: 'https://llm.example.com/v1/', model: 'm1', seed, fetchImpl, ...extra });
  const deltas: ChatDelta[] = [];
  const result = await model.streamTurn({ toolsEnabled: true, signal: new AbortController().signal, onDelta: (delta) => deltas.push(delta) });
  return { model, result, deltas };
}

describe('createOpenAiChatModel', () => {
  it('accumulates tool calls by index, invents a missing id and flags invalid JSON', async () => {
    const { fetchImpl, calls } = fakeFetch([
      sse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'abc', function: { name: 'read_page', arguments: '{"path":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 1, function: { name: 'read_page', arguments: '{broken' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 7, completion_tokens: 3 } },
        '[DONE]',
      ]),
    ]);
    const { result, deltas } = await turn(fetchImpl);
    expect(result.stop).toBe('tool_calls');
    expect(result.toolCalls).toEqual([
      { id: 'abc', name: 'read_page', input: { path: 'a' } },
      { id: 'call_1_1', name: 'read_page', input: {}, invalid: expect.stringContaining('INVALID_JSON') },
    ]);
    expect(result.usage).toEqual({ inputTokens: 7, outputTokens: 3, cacheReadTokens: 0 });
    expect(deltas.some((delta) => delta.type === 'tool-args')).toBe(true);
    expect(calls[0]!.url).toBe('https://llm.example.com/v1/chat/completions');
    expect(calls[0]!.init.redirect).toBe('error');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer sk-secret');
    expect(calls[0]!.body.stream_options).toEqual({ include_usage: true });
  });

  it('treats a tool call finished with "stop" as a tool call, and sends no auth header without a key', async () => {
    const { fetchImpl, calls } = fakeFetch([
      sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: 't', function: { name: 'read_page', arguments: '{}' } }] }, finish_reason: 'stop' }] }]),
    ]);
    const { result } = await turn(fetchImpl, { apiKey: '' });
    expect(result.stop).toBe('tool_calls');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it('accepts a non-streamed JSON answer, with reasoning shown as thinking and think tags hidden', async () => {
    const json = new Response(JSON.stringify({
      choices: [{ message: { content: '<think>hidden</think>Final answer', reasoning_content: 'because' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 4 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    const { result, deltas } = await turn(fakeFetch([json]).fetchImpl);
    expect(result).toMatchObject({ stop: 'end', toolCalls: [], usage: { inputTokens: 2, outputTokens: 4 } });
    expect(deltas.filter((d) => d.type === 'text').map((d) => (d as { text: string }).text).join('')).toBe('Final answer');
    expect(deltas.filter((d) => d.type === 'thinking').map((d) => (d as { text: string }).text).join('')).toBe('becausehidden');
  });

  it('retries once without stream_options when the server rejects it, and remembers', async () => {
    const reject = () => new Response('{"error":{"message":"Unknown parameter: stream_options"}}', { status: 400 });
    const ok = () => sse([{ choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] }, '[DONE]']);
    const { fetchImpl, calls } = fakeFetch([reject, ok, ok]);
    const { model, result } = await turn(fetchImpl);
    expect(result.stop).toBe('end');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body.stream_options).toBeDefined();
    expect(calls[1]!.body.stream_options).toBeUndefined();
    await model.streamTurn({ toolsEnabled: false, signal: new AbortController().signal, onDelta: () => undefined });
    expect(calls).toHaveLength(3);
    expect(calls[2]!.body.stream_options).toBeUndefined();
    expect(calls[2]!.body.tools).toBeUndefined();
  });

  it('does not retry an unrelated 400 and never leaks the key in an error', async () => {
    const { fetchImpl, calls } = fakeFetch([() => new Response('bad request for key sk-secret', { status: 400 })]);
    await expect(turn(fetchImpl)).rejects.toThrow(/HTTP 400: bad request for key \[redacted\]/);
    expect(calls).toHaveLength(1);
  });

  it('maps refusals and finish reasons', async () => {
    const refusal = await turn(fakeFetch([sse([{ choices: [{ delta: { refusal: 'I cannot' }, finish_reason: 'stop' }] }])]).fetchImpl);
    expect(refusal.result.stop).toBe('refusal');
    const filtered = await turn(fakeFetch([sse([{ choices: [{ delta: { content: 'x' }, finish_reason: 'content_filter' }] }])]).fetchImpl);
    expect(filtered.result.stop).toBe('refusal');
    const cut = await turn(fakeFetch([sse([{ choices: [{ delta: { content: 'x' }, finish_reason: 'length' }] }])]).fetchImpl);
    expect(cut.result.stop).toBe('max_tokens');
  });

  it('maps HTTP statuses and a dropped stream to errors', async () => {
    await expect(turn(fakeFetch([() => new Response('', { status: 401 })]).fetchImpl)).rejects.toThrow('Test server rejected the API key (HTTP 401)');
    await expect(turn(fakeFetch([() => new Response('', { status: 429 })]).fetchImpl)).rejects.toThrow(/rate limit/);
    await expect(turn(fakeFetch([() => new Response('', { status: 503 })]).fetchImpl)).rejects.toThrow(/unavailable/);
    await expect(turn(fakeFetch([sse([{ choices: [{ delta: { content: 'partial' } }] }])]).fetchImpl)).rejects.toThrow(/before it was complete/);
  });

  it('ends a stream that goes quiet', async () => {
    const quiet = new Response(new ReadableStream({ start: () => undefined }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    await expect(turn(fakeFetch([quiet]).fetchImpl, { chunkIdleMs: 20 })).rejects.toThrow(/stopped responding/);
  });
});

describe('readSsePayloads', () => {
  const read = async (chunks: number, text: string) => {
    const chunk = new TextEncoder().encode(text);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({ pull: (controller) => { if (sent++ < chunks) controller.enqueue(chunk); else controller.close(); } });
    const payloads: unknown[] = [];
    for await (const payload of readSsePayloads(body, 1000, 'Server', { done: false })) payloads.push(payload);
    return payloads;
  };

  it('refuses a line without an end and reads any number of ended ones', async () => {
    const chunk = 'a'.repeat(64 * 1024);
    await expect(read(200, chunk)).rejects.toThrow('Server sent a line that is too long');
    expect(await read(200, `data: {"model":"${chunk}"}\n\n`)).toHaveLength(200);
  });

  it('takes a long line in small chunks without searching all of it for every chunk', async () => {
    const start = performance.now();
    await read(30_000, 'a'.repeat(64));
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

describe('createOpenAiCompatChatModel', () => {
  it('refuses a metadata address before sending anything', async () => {
    const { fetchImpl, calls } = fakeFetch([]);
    const model = createOpenAiCompatChatModel({ baseUrl: 'http://169.254.169.254/v1', apiKey: '', modelId: 'm', seed, scope: 'instance', fetchImpl });
    await expect(model.streamTurn({ toolsEnabled: true, signal: new AbortController().signal, onDelta: () => undefined })).rejects.toThrow(/metadata/);
    expect(calls).toHaveLength(0);
  });

  it('refuses a private address for a member', async () => {
    const { fetchImpl, calls } = fakeFetch([]);
    const model = createOpenAiCompatChatModel({ baseUrl: 'https://10.1.2.3/v1', apiKey: '', modelId: 'm', seed, scope: 'user', fetchImpl });
    await expect(model.streamTurn({ toolsEnabled: true, signal: new AbortController().signal, onDelta: () => undefined })).rejects.toThrow(/public https/);
    expect(calls).toHaveLength(0);
  });
});

describe('listOpenAiCompatModels', () => {
  it('returns the sorted, de-duplicated ids', async () => {
    const { fetchImpl, calls } = fakeFetch([() => new Response(JSON.stringify({ data: [{ id: 'b' }, { id: 'a' }, { id: 'a' }, { id: 'has space' }, {}] }), { status: 200 })]);
    expect(await listOpenAiCompatModels({ baseUrl: 'http://localhost:11434/v1', scope: 'instance', apiKey: '' }, fetchImpl)).toEqual(['a', 'b']);
    expect(calls[0]!.url).toBe('http://localhost:11434/v1/models');
  });
});

describe('verifyOpenAiCompatServer', () => {
  const endpoint = { baseUrl: 'http://localhost:11434/v1', scope: 'instance' as const, apiKey: 'sk-secret-key', model: 'o3-mini' };
  const json = (status: number, body: unknown): Response => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

  it('retries once with max_completion_tokens when a reasoning model rejects max_tokens', async () => {
    const { fetchImpl, calls } = fakeFetch([
      () => json(400, { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." } }),
      () => json(200, { choices: [] }),
    ]);
    expect(await verifyOpenAiCompatServer(endpoint, fetchImpl)).toEqual({ verdict: 'ok' });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body).toMatchObject({ max_tokens: 1 });
    expect(calls[1]!.body).toMatchObject({ max_completion_tokens: 1 });
    expect(calls[1]!.body).not.toHaveProperty('max_tokens');
    expect(calls[1]!.body).not.toHaveProperty('temperature');
  });

  it('any other 400 means the server was reached: ok with a redacted, short warning, never "unavailable"', async () => {
    const { fetchImpl, calls } = fakeFetch([() => json(400, { error: { message: `Bad request from key ${endpoint.apiKey} ${'x'.repeat(600)}` } })]);
    const result = await verifyOpenAiCompatServer(endpoint, fetchImpl);
    expect(calls).toHaveLength(1);
    expect(result.verdict).toBe('ok');
    expect(result.message).toBeDefined();
    expect(result.message).not.toContain(endpoint.apiKey);
    expect(result.message!.length).toBeLessThan(450);
  });

  it('a 400 that says the model does not exist is model_missing with the server message', async () => {
    const { fetchImpl } = fakeFetch([() => json(400, { error: { message: 'The model `o3-mini` does not exist' } })]);
    expect(await verifyOpenAiCompatServer(endpoint, fetchImpl)).toMatchObject({ verdict: 'model_missing', message: expect.stringContaining('does not exist') });
  });

  it('still maps 401, 404, 429 and 5xx as before', async () => {
    expect((await verifyOpenAiCompatServer(endpoint, fakeFetch([() => json(401, {})]).fetchImpl)).verdict).toBe('rejected');
    expect((await verifyOpenAiCompatServer(endpoint, fakeFetch([() => json(404, {})]).fetchImpl)).verdict).toBe('model_missing');
    expect((await verifyOpenAiCompatServer(endpoint, fakeFetch([() => json(429, {})]).fetchImpl)).verdict).toBe('ok');
    expect((await verifyOpenAiCompatServer(endpoint, fakeFetch([() => json(503, {})]).fetchImpl)).verdict).toBe('unavailable');
  });
});
