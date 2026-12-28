import { serializeEnvelope } from '@sentry/core';
import { describe, expect, it } from 'vitest';
import { scrubBreadcrumb, scrubEvent, scrubText, scrubTransport, scrubUrl } from './sentryScrub.js';

describe('scrubUrl', () => {
  it('drops the query, the fragment and credentials', () => {
    expect(scrubUrl('https://wiki.example.com/s/eng/p/abc?share=TOKEN#x')).toBe('https://wiki.example.com/s/eng/p/abc');
    expect(scrubUrl('https://user:ghp_secret@github.com/org/repo.git')).toBe('https://github.com/org/repo.git');
    expect(scrubUrl('/s/eng?q=search words')).toBe('/s/eng');
  });
  it('hides tokens inside paths', () => {
    expect(scrubUrl('/share/AbC123/p/page1')).toBe('/share/[token]/p/page1');
    expect(scrubUrl('/invite/TKN')).toBe('/invite/[token]');
    expect(scrubUrl('https://h/api/share/TKN/board?x=1')).toBe('https://h/api/share/[token]/board');
  });
  it('hides the token of an artifact, of a Teams card image, and one behind encoded slashes', () => {
    expect(scrubUrl('https://h/art/eyJw.x-Y_z/data/a.json?v=1')).toBe('https://h/art/[token]/data/a.json');
    expect(scrubUrl('/a/teams-card/eyJh.eyJw.x_y.png')).toBe('/a/teams-card/[token]');
    expect(scrubUrl('/x/%2Fshare%2FTKN%2Fp%2F1')).toBe('/x/%2Fshare%2F[token]%2Fp%2F1');
    expect(scrubUrl('/a/0f3c/plan.png')).toBe('/a/0f3c/plan.png'); // the public asset store has no token
  });
  it('leaves nothing for an empty value', () => {
    expect(scrubUrl('')).toBeUndefined();
    expect(scrubUrl(undefined)).toBeUndefined();
  });
});

describe('scrubText', () => {
  it('cleans URLs inside a sentence', () => {
    expect(scrubText('Failed GET https://h/api/x?token=ZZ now')).toBe('Failed GET https://h/api/x now');
  });

  it.each([
    ['GET /api/share/TKN', 'GET /api/share/[token]'],
    ['PUT /api/share/TKN/board failed', 'PUT /api/share/[token]/board failed'],
    ['at /share/TKN, then /art/TKN/index.html', 'at /share/[token] then /art/[token]/index.html'],
    ["socket 'wss://h/collab/p1?share=TKN' closed", "socket 'wss://h/collab/p1' closed"],
    ['GET /files/eng/plan%20(1).pdf?share=TKN', 'GET /files/eng/plan%20(1).pdf'],
    ['GET https://h/files/eng/plan%20(1).pdf?share=TKN#p2', 'GET https://h/files/eng/plan%20(1).pdf#p2'],
    ['GET /files/eng/Übersicht.pdf?share=TKN', 'GET /files/eng/Übersicht.pdf'],
    ["GET /api/search?q=it's&share=TKN", "GET /api/search's"],
    ['report.pdf?share=TKN', 'report.pdf'],
    ['returnTo %2Fshare%2FTKN', 'returnTo %2Fshare%2F[token]'],
    ['Why? 3/4 of a?.b and /s/eng/p/1 stay', 'Why? 3/4 of a?.b and /s/eng/p/1 stay'],
  ])('%s', (text, expected) => {
    expect(scrubText(text)).toBe(expected);
  });

  it('leaves serialized JSON valid', () => {
    const value = { text: 'say "/share/TKN" or \\/share/TKN\\ or "/x?a=1" or "https://h/x?a=1" or "b (1).pdf?a=1"', href: '/files/eng/a.pdf?share=TKN' };
    const out = scrubText(JSON.stringify(value));
    expect(out).not.toContain('TKN');
    expect(JSON.parse(out)).toEqual({ text: 'say "/share/[token]" or \\/share/[token]\\ or "/x" or "https://h/x" or "b (1).pdf"', href: '/files/eng/a.pdf' });
  });

  it('takes linear time on the embedded fonts and pictures of a recording', () => {
    const start = performance.now();
    scrubText('/AAAA'.repeat(40_000));
    scrubText('&a'.repeat(40_000));
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe('scrubBreadcrumb', () => {
  it('drops console and input crumbs and cleans the URLs of the rest', () => {
    expect(scrubBreadcrumb({ category: 'console', message: 'x' })).toBeNull();
    expect(scrubBreadcrumb({ category: 'ui.input', message: 'typed' })).toBeNull();
    expect(scrubBreadcrumb({ category: 'fetch', data: { url: '/api/a?share=T', status_code: 200 } })).toEqual({ category: 'fetch', data: { url: '/api/a', status_code: 200 } });
  });

  it('keeps a click as its selector only: attribute values, element text and data are gone', () => {
    const out = scrubBreadcrumb({
      type: 'default',
      category: 'ui.click',
      message: 'div#root > button.save[aria-label="Delete Q3 plan"][title=\'Secret\']',
      data: { text: 'Q3 plan', nodeId: 4 },
      innerText: 'Q3 plan',
    } as never);
    expect(out).toEqual({ type: 'default', category: 'ui.click', message: 'div#root > button.save[aria-label][title]' });
    expect(JSON.stringify(out)).not.toMatch(/Q3|Secret/);
    expect(scrubBreadcrumb({ category: 'ui.click', message: 'x'.repeat(900) })?.message).toHaveLength(300);
  });
});

describe('scrubEvent', () => {
  it('keeps the user id only and a clean request', () => {
    const out = scrubEvent({
      user: { id: 7, email: 'a@b.c', username: 'x' },
      request: { url: 'https://h/s/a?q=1', headers: { Authorization: 'Bearer t', Cookie: 'c=1', 'User-Agent': 'UA' }, cookies: { a: 'b' }, data: 'body' },
    });
    expect(out.user).toEqual({ id: '7' });
    expect(out.request).toEqual({ url: 'https://h/s/a', headers: { 'User-Agent': 'UA' } });
  });
  it('drops an anonymous user entirely', () => {
    expect(scrubEvent({ user: { ip_address: '1.1.1.1' } }).user).toBeUndefined();
  });
});

describe('scrubTransport', () => {
  async function pass(type: string, payload: unknown): Promise<unknown> {
    const sent: unknown[] = [];
    const transport = scrubTransport({ send: async (envelope: never) => void sent.push(envelope) });
    await transport.send([{ event_id: 'e1' }, [[{ type }, payload]]] as never);
    const [header, [item]] = sent[0] as [unknown, [[unknown, unknown]]];
    expect(header).toEqual({ event_id: 'e1' });
    expect(item[0]).toEqual({ type });
    return item[1];
  }

  it('cleans every text and key, wherever it is', async () => {
    const payload = {
      urls: ['https://h/share/TKN/p/1', 'https://h/login?returnTo=%2Fshare%2FTKN'],
      exception: { values: [{ stacktrace: { frames: [{ filename: 'https://h/share/TKN', lineno: 3 }] } }] },
      extra: { '/share/TKN': [1, null, { deep: '/art/TKN/x' }] },
    };
    expect(await pass('replay_event', payload)).toEqual({
      urls: ['https://h/share/[token]/p/1', 'https://h/login'],
      exception: { values: [{ stacktrace: { frames: [{ filename: 'https://h/share/[token]', lineno: 3 }] } }] },
      extra: { '/share/[token]': [1, null, { deep: '/art/[token]/x' }] },
    });
    expect(JSON.stringify(payload)).toContain('TKN'); // a copy, not the SDK's own object
  });

  it('cleans a recording and leaves a screenshot alone', async () => {
    expect(await pass('replay_recording', '{"segment_id":0}\n[{"type":4,"data":{"href":"https://h/share/TKN"}}]')).toBe(
      '{"segment_id":0}\n[{"type":4,"data":{"href":"https://h/share/[token]"}}]',
    );
    const png = new TextEncoder().encode('/share/TKN');
    expect(await pass('attachment', png)).toBe(png);
  });

  it('gives each item the length in bytes of what is sent', async () => {
    const recording = '{"segment_id":0}\n[{"type":4,"data":{"href":"https://h/share/TKN","text":"Größe 🎉\\nzwei"}}]';
    const span = { items: [{ name: '/share/TKN – Übersicht' }] };
    const bytes = (text: string) => new TextEncoder().encode(text);
    const png = new Uint8Array([10, 0, 255, 10]);
    const sent: unknown[] = [];
    await scrubTransport({ send: async (envelope: never) => void sent.push(envelope) }).send([
      { event_id: 'e1' },
      [
        [{ type: 'replay_event' }, { urls: ['https://h/share/TKN'] }],
        [{ type: 'replay_recording', length: bytes(recording).byteLength }, recording],
        [{ type: 'span', length: bytes(JSON.stringify(span)).byteLength }, span],
        [{ type: 'attachment', length: png.byteLength }, png],
      ],
    ] as never);

    // Read as Sentry reads it: a header line, then `length` bytes, or the rest of the line without a length.
    let rest = serializeEnvelope(sent[0] as never) as Uint8Array;
    const line = () => {
      const end = rest.indexOf(10) === -1 ? rest.length : rest.indexOf(10);
      const out = new TextDecoder().decode(rest.subarray(0, end));
      rest = rest.subarray(end + 1);
      return out;
    };
    expect(JSON.parse(line())).toEqual({ event_id: 'e1' });
    const items: Array<[string, Uint8Array]> = [];
    while (rest.length > 0) {
      const { type, length } = JSON.parse(line()) as { type: string; length?: number };
      if (length === undefined) items.push([type, bytes(line())]);
      else {
        items.push([type, rest.slice(0, length)]);
        expect([undefined, 10]).toContain(rest[length]); // the end, or the line break before the next header
        rest = rest.subarray(length + 1);
      }
    }
    expect(items).toEqual([
      ['replay_event', bytes('{"urls":["https://h/share/[token]"]}')],
      ['replay_recording', bytes(recording.replace('TKN', '[token]'))],
      ['span', bytes('{"items":[{"name":"/share/[token] – Übersicht"}]}')],
      ['attachment', png],
    ]);
  });

  it('sends the message of a report as it was typed', async () => {
    const message = 'Is /s/eng?tab=2 broken?';
    expect(await pass('feedback', { contexts: { feedback: { message, url: 'https://h/share/TKN' } } })).toEqual({
      contexts: { feedback: { message, url: 'https://h/share/[token]' } },
    });
  });
});
