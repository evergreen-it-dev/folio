// @vitest-environment jsdom
/**
 * Optional analytics: inert without a server-provided key; with one, anonymous (no profiles, no cookies),
 * continuing the visit the marketing site handed over in the address.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetAnalyticsForTests, captureHandoff, initAnalytics, posthogOptions, track, trackEdit, trackPageOpen, visitorHeaders } from './index';

const DID = '01a10fdf-134a-7692-9992-0db75ffa855a';
const SID = '01a10fdf-134a-7692-9992-0db8a042b399';

beforeEach(() => {
  __resetAnalyticsForTests();
  window.history.replaceState(null, '', '/');
});
afterEach(() => {
  vi.doUnmock('posthog-js');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('captureHandoff', () => {
  it('reads the ids and removes only them from the address', () => {
    window.history.replaceState(null, '', `/s/acme?x=1&ph_did=${DID}&ph_sid=${SID}#h`);
    expect(captureHandoff()).toEqual({ did: DID, sid: SID });
    expect(window.location.pathname + window.location.search + window.location.hash).toBe('/s/acme?x=1#h');
  });

  it('removes junk from the address and ignores it', () => {
    window.history.replaceState(null, '', '/?ph_did=not-a-uuid&ph_sid=zzz');
    expect(captureHandoff()).toBeNull();
    expect(window.location.search).toBe('');
  });

  it('does nothing when there is nothing to read', () => {
    window.history.replaceState(null, '', '/?a=b');
    expect(captureHandoff()).toBeNull();
    expect(window.location.search).toBe('?a=b');
  });
});

describe('posthogOptions', () => {
  it('is anonymous: no profiles, no cookies, no autocapture, inputs masked, Do Not Track respected', () => {
    const o = posthogOptions({ key: 'phc_x', host: 'https://eu.i.posthog.com' }, null);
    expect(o).toMatchObject({
      api_host: 'https://eu.i.posthog.com',
      ui_host: 'https://eu.posthog.com',
      persistence: 'sessionStorage',
      person_profiles: 'identified_only',
      autocapture: false,
      respect_dnt: true,
      session_recording: { maskAllInputs: true },
    });
    expect(o).not.toHaveProperty('bootstrap');
  });

  it('boots from the visit the site handed over', () => {
    expect(posthogOptions({ key: 'k', host: 'https://eu.i.posthog.com' }, { did: DID, sid: SID })).toMatchObject({ bootstrap: { distinctID: DID, sessionID: SID } });
    expect(posthogOptions({ key: 'k', host: 'https://eu.i.posthog.com' }, { did: DID, sid: null }).bootstrap).toEqual({ distinctID: DID });
  });
});

describe('off without a key', () => {
  it('loads nothing and every call is a no-op', async () => {
    const init = vi.fn();
    vi.doMock('posthog-js', () => ({ default: { init } }));
    initAnalytics(undefined);
    track('x');
    trackPageOpen('doc', 'acme');
    trackEdit('doc', 'p1');
    await new Promise((r) => setTimeout(r, 10));
    expect(init).not.toHaveBeenCalled();
    expect(visitorHeaders()).toEqual({});
  });
});

describe('with a key', () => {
  it('initialises once, flushes what was queued and offers the visitor header', async () => {
    const capture = vi.fn();
    const init = vi.fn((_k: string, c: { loaded: (p: unknown) => void }) =>
      c.loaded({ capture, debug: () => {}, get_distinct_id: () => DID, get_session_id: () => SID }),
    );
    vi.doMock('posthog-js', () => ({ default: { init } }));
    const m = await import('./index');
    m.initAnalytics({ key: 'phc_x', host: 'https://eu.i.posthog.com' });
    m.initAnalytics({ key: 'phc_x', host: 'https://eu.i.posthog.com' });
    m.trackPageOpen('table', 'acme-handbook');
    await vi.waitFor(() => expect(init).toHaveBeenCalledTimes(1));
    expect(capture).toHaveBeenCalledWith('page_open', { kind: 'table', space_slug: 'acme-handbook' });
    m.trackEdit('doc', 'p1', 'acme');
    m.trackEdit('doc', 'p1', 'acme');
    expect(capture.mock.calls.filter((c) => c[0] === 'page_edit')).toHaveLength(1);
    expect(m.visitorHeaders()).toEqual({ 'x-folio-visitor': DID });
  });
});

describe('the address of the page (the real library)', () => {
  it('leaves without the token of a share link: page, referrer, flag request', async () => {
    // The "Sign in" link of a shared page: /login?returnTo=/share/<token>, reached from /share/<token>.
    const token = 'shr_4f9a1c77d2';
    window.history.replaceState(null, '', `/login?returnTo=${encodeURIComponent(`/share/${token}`)}`);
    vi.spyOn(document, 'referrer', 'get').mockReturnValue(`${window.location.origin}/share/${token}`);
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => (requests.push(String(url)), new Response('{}'))));
    const { default: posthog } = await vi.importActual<typeof import('posthog-js')>('posthog-js');
    const events: unknown[] = [];
    posthog.on('eventCaptured', (event: unknown) => void events.push(event));
    vi.doMock('posthog-js', () => ({ default: posthog }));
    const m = await import('./index');
    m.initAnalytics({ key: 'phc_test', host: 'http://127.0.0.1:9' });
    m.track('demo_login_screen_view');
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
    window.history.pushState(null, '', `/share/${token}`);
    await vi.waitFor(() => expect(JSON.stringify(events)).toContain('/share/[token]'));
    expect(JSON.stringify(events)).toContain('/login');
    expect(JSON.stringify(events)).not.toContain(token);
    // The library asks for flags once its configuration has arrived, with the first address and referrer of the visit.
    await vi.waitFor(() => expect(requests.join()).toContain('/config'));
    posthog.reloadFeatureFlags();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(requests.filter((url) => url.includes('/flags'))).toEqual([]);
  });

  it('is cleaned in a recording too, which has to reach before_send uncompressed', () => {
    const options = posthogOptions({ key: 'k', host: 'https://eu.i.posthog.com' }, null);
    expect(options.session_recording.compress_events).toBe(false);
    const data = [{ type: 4, data: { href: 'https://h/share/TKN' } }, { type: 2, data: { attributes: { rr_src: '/art/TKN/index.html', href: '/files/eng/a.pdf?share=TKN' } } }];
    const sent = options.before_send({ uuid: 'u', event: '$snapshot', properties: { token: 'phc_x', $snapshot_data: data }, $set_once: { $initial_pathname: '/share/TKN' }, $set: { url: '/share/TKN' } });
    expect(JSON.stringify(sent)).not.toContain('TKN');
    expect(sent).toMatchObject({ event: '$snapshot', properties: { token: 'phc_x', $snapshot_data: [{ data: { href: 'https://h/share/[token]' } }, {}] } });
  });
});
