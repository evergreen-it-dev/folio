import { describe, expect, it } from 'vitest';
import { createMinimaxChatModel, createMinimaxStreamFilter, parseMinimaxModel, resetMinimaxThinkingMemory } from './minimax.js';

function feed(chunks: string[]): { text: string; reasoning: string } {
  const filter = createMinimaxStreamFilter();
  let text = '';
  let reasoning = '';
  for (const chunk of chunks) {
    const out = filter.push(chunk);
    text += out.text;
    reasoning += out.reasoning;
  }
  return { text: text + filter.flush(), reasoning };
}

describe('createMinimaxStreamFilter', () => {
  const source = '<think>first</think>\n\nAnswer one. <think>second</think>Answer two.<minimax:tool_call>name</minimax:tool_call> End.';

  it('gives the same result however the text is split across chunks', () => {
    const whole = feed([source]);
    expect(whole).toEqual({ text: 'Answer one. Answer two. End.', reasoning: 'firstsecond' });
    expect(feed(source.split(''))).toEqual(whole);
    for (let cut = 1; cut < source.length; cut += 1) {
      expect(feed([source.slice(0, cut), source.slice(cut)])).toEqual(whole);
    }
  });

  it('drops an unclosed hidden block and keeps text that only looks like a tag', () => {
    expect(feed(['Answer <think>never closed'])).toEqual({ text: 'Answer ', reasoning: 'never closed' });
    expect(feed(['a < b and <thi'])).toEqual({ text: 'a < b and <thi', reasoning: '' });
  });
});

describe('parseMinimaxModel', () => {
  it('turns the thinking suffix into a flag', () => {
    expect(parseMinimaxModel('MiniMax-M3-thinking')).toEqual({ model: 'MiniMax-M3', thinking: true });
    expect(parseMinimaxModel('MiniMax-M3.1-Flash')).toEqual({ model: 'MiniMax-M3.1-Flash', thinking: false });
  });
});

describe('createMinimaxChatModel thinking field', () => {
  const seed = { system: { stable: 's', volatile: '' }, history: [], userMessage: 'hi', tools: [] } as never;
  const sse = () => new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });

  async function run(modelId: string, fetchImpl: typeof fetch) {
    const real = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    try {
      const model = createMinimaxChatModel({ apiKey: 'k', modelId, seed });
      return await model.streamTurn({ toolsEnabled: false, signal: new AbortController().signal, onDelta: () => undefined });
    } finally {
      globalThis.fetch = real;
    }
  }

  it('retries once with the adaptive type when the model requires it, and remembers it', async () => {
    resetMinimaxThinkingMemory();
    const bodies: Array<Record<string, unknown>> = [];
    const fake = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(body);
      return (body.thinking as { type?: string } | undefined)?.type === 'adaptive' ? sse() : new Response('{"error":{"message":"this model requires adaptive thinking"}}', { status: 400 });
    }) as unknown as typeof fetch;
    expect((await run('MiniMax-M9-Flash', fake)).stop).toBe('end');
    expect(bodies.map((b) => (b.thinking as { type: string }).type)).toEqual(['disabled', 'adaptive']);
    bodies.length = 0;
    await run('MiniMax-M9-Flash', fake);
    expect(bodies.map((b) => (b.thinking as { type: string }).type)).toEqual(['adaptive']);
  });

  it('drops the thinking field when the model rejects any value', async () => {
    resetMinimaxThinkingMemory();
    const bodies: Array<Record<string, unknown>> = [];
    const fake = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(body);
      return 'thinking' in body ? new Response('unknown field: thinking', { status: 400 }) : sse();
    }) as unknown as typeof fetch;
    expect((await run('MiniMax-M8', fake)).stop).toBe('end');
    expect(bodies.map((b) => 'thinking' in b)).toEqual([true, false]);
    expect(bodies[1]?.reasoning_split).toBe(true);
  });
});
