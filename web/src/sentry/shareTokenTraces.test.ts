// @vitest-environment jsdom
/**
 * The token of a share link stays out of browser traces: the page's own calls to /api/share/<token> become spans, and a
 * span is named after the path. The real @sentry/react with the options of the app; the network is a recorder.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SentryWebConfig } from '@shared/contracts';
import { scrubEvent } from '@shared/sentryScrub';
import { __resetSentryForTests } from '.';

const CONFIG: SentryWebConfig = { dsn: 'https://key@reporting.acme.example/1', environment: 'test', tracesSampleRate: 1 };
const TOKEN = 'SHARE-TOKEN-1';

let envelopes: string[] = [];

beforeEach(() => {
  envelopes = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('reporting.acme.example')) {
      envelopes.push(typeof init?.body === 'string' ? init.body : new TextDecoder().decode(init?.body as Uint8Array));
      return new Response('{}');
    }
    return new Response(JSON.stringify({ title: 'Handbook' }), { headers: { 'content-type': 'application/json' } });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('spans of calls to a share link', () => {
  it('leave the browser without the token', async () => {
    const { initSentry } = await import('.');
    const sdk = await import('@sentry/react');
    initSentry(CONFIG);
    await vi.waitFor(() => expect(sdk.getClient()).toBeDefined());
    const { api } = await import('../app/api');
    await sdk.startSpan({ name: '/share/[token]', op: 'navigation', forceTransaction: true }, () => api.getSharedPage(TOKEN));
    await sdk.flush(2000);

    const traces = envelopes.filter((body) => body.includes('"type":"transaction"'));
    expect(traces.join('\n')).toContain('/api/share/'); // the call is in the trace
    expect(traces.join('\n')).not.toContain(TOKEN);
  });

  it('are cleaned whichever way the path is written', () => {
    for (const description of [`GET /api/share/${TOKEN}`, `POST /api/share/${TOKEN}/board`, `/share/${TOKEN}`, `GET https://wiki.example.com/api/share/${TOKEN}`]) {
      const event = scrubEvent({ type: 'transaction', spans: [{ description, data: {} }] });
      expect(JSON.stringify(event), description).not.toContain(TOKEN);
    }
  });
});

describe('what no event hook of the SDK cleans', () => {
  it('a single web vital span and an error without a stack leave without the token', async () => {
    __resetSentryForTests();
    window.history.replaceState(null, '', `/share/${TOKEN}`);
    const { initSentry } = await import('.');
    const sdk = await import('@sentry/react');
    const before = sdk.getClient();
    initSentry(CONFIG);
    await vi.waitFor(() => expect(sdk.getClient()).not.toBe(before));
    // What the SDK does for a late INP (browser-utils, emitSpan): the span is named after the page and sent on its own.
    const page = sdk.getCurrentScope().getScopeData().transactionName;
    expect(page).toBe(`/share/${TOKEN}`);
    sdk.startInactiveSpan({ name: 'button', attributes: { 'sentry.transaction': page }, experimental: { standalone: true } } as never).end();
    // Without a stack the SDK takes the address of the page for the file name.
    window.dispatchEvent(new ErrorEvent('error', { message: 'Script failed' }));
    await sdk.flush(2000);

    const sent = envelopes.join('\n');
    expect(sent).toContain('"type":"span"');
    expect(sent).toContain('Script failed');
    expect(sent).toContain('/share/[token]');
    expect(sent).not.toContain(TOKEN);
  });
});
