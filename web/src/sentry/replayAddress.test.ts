// @vitest-environment jsdom
/**
 * Session Replay with the real SDK: what leaves the browser when an error happens on a shared page. The documentation
 * promises that a share token is never sent; the token is in the address of the page and in its file links.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { __resetSentryForTests, initSentry, replayOptions } from '.';

const TOKEN = 'shr_4f9a1c77d2';

afterEach(() => {
  vi.unstubAllGlobals();
  __resetSentryForTests();
  delete (process as { type?: string }).type;
  document.body.innerHTML = '';
});

it('a recording sent after an error on a shared page holds no share token', async () => {
  window.history.replaceState(null, '', `/share/${TOKEN}`);
  document.body.innerHTML = `<main><a href="/files/eng/report.pdf?share=${TOKEN}">report</a></main>`;
  // The SDK records only in a browser; a Node process with a window counts as one when it calls itself a renderer.
  Object.defineProperty(process, 'type', { value: 'renderer', configurable: true });
  const sent: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = init?.body;
      sent.push(typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array));
      return new Response('{}');
    }),
  );
  initSentry({
    dsn: 'http://key@127.0.0.1:9/1',
    environment: 'test',
    tracesSampleRate: 0,
    replay: { enabled: true, sessionSampleRate: 0, onErrorSampleRate: 1 },
  });
  const sdk = await import('@sentry/react');
  await vi.waitFor(() => expect(sdk.getReplay()?.getRecordingMode()).toBe('buffer'));
  // The SDK sends nothing shorter than five seconds.
  await new Promise((resolve) => setTimeout(resolve, 5_100));
  sdk.captureException(new Error('render failed'));
  // In a browser the error sends the buffer by itself; the timers the SDK uses for that do not run in jsdom, so ask for
  // it the way "Report a problem" does.
  await sdk.getReplay()!.flush();
  await vi.waitFor(() => expect(sent.some((body) => body.includes('"type":"replay_event"'))).toBe(true), { timeout: 5_000 });

  const errors = sent.filter((body) => body.includes('"type":"event"'));
  expect(errors.join()).toContain('/share/[token]');
  expect(errors.join()).not.toContain(TOKEN);
  const recordings = sent.filter((body) => body.includes('"type":"replay_event"')).join();
  // Where the token is, by the shape around it: the list of addresses, the recorded page address, the link.
  const found = recordings.split(TOKEN).slice(0, -1).map((before) => before.slice(-24));
  expect(found).toEqual([]);
  // The recording is still there, and Sentry can cut it out of the envelope by its length.
  const envelope = new TextEncoder().encode(sent.find((body) => body.includes('"type":"replay_recording"')));
  const header = /\{"type":"replay_recording","length":(\d+)\}\n/.exec(new TextDecoder().decode(envelope))!;
  const start = new TextEncoder().encode(new TextDecoder().decode(envelope).slice(0, header.index) + header[0]).length;
  expect(envelope.length - start).toBe(Number(header[1])); // the last item
  const segment = recordings.split('\n').find((line) => line.startsWith('['))!;
  const events = JSON.parse(segment) as Array<{ type: number; data: { href?: string } }>;
  expect(events.find((event) => event.type === 4)?.data.href).toContain('/share/[token]');
  expect(segment).toContain('/files/eng/report.pdf"');
}, 20_000);

it('records without compression, which would hide the addresses from the scrubber', () => {
  expect(replayOptions().useCompression).toBe(false); // jsdom has no worker, so the test above cannot tell
});
