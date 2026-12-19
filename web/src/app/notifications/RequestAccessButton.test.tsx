// @vitest-environment jsdom
/**
 * Round 31 — the "ask for access" button from the 404 screen: it sends the
 * request and turns into text, and a 409 ("access is already there") shows
 * its own clear line, not the raw server error. The server answers 202 for any
 * request, so "sent" is remembered by the tab (sessionStorage) across a reload.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { RequestAccessButton } from './RequestAccessButton';
import { RequestPageAccessButton } from './PageAccessActions';
import '../i18n/register';

const authUser = vi.hoisted(() => ({ id: 'user-a' }));
vi.mock('../auth/AuthProvider', () => ({
  useAuthOptional: () => ({ user: { id: authUser.id, isAdmin: false } }),
}));

beforeAll(async () => {
  await i18next.changeLanguage('en');
});

beforeEach(() => {
  authUser.id = 'user-a';
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

function stubFetch(response: { ok: boolean; status?: number; body?: unknown }) {
  const fn = vi.fn().mockResolvedValue({
    ok: response.ok,
    status: response.status ?? (response.ok ? 202 : 500),
    statusText: '',
    json: () => Promise.resolve(response.body ?? {}),
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function renderButton() {
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <RequestAccessButton space="docs" />
    </QueryClientProvider>,
  );
}

describe('RequestAccessButton', () => {
  it('posts the request and turns into a "sent" line', async () => {
    const fetchMock = stubFetch({ ok: true, body: { ok: true } });
    renderButton();

    fireEvent.click(screen.getByRole('button', { name: 'Request access' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/access-requests',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ space: 'docs' }) }),
      ),
    );
    await waitFor(() => expect(screen.getByText(/Request sent/)).toBeTruthy());
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('still shows "sent" after a reload (a fresh mount) without asking the server again', async () => {
    const fetchMock = stubFetch({ ok: true, body: { ok: true } });
    const first = renderButton();
    fireEvent.click(screen.getByRole('button', { name: 'Request access' }));
    await waitFor(() => expect(screen.getByText(/Request sent/)).toBeTruthy());
    first.unmount();

    renderButton();
    expect(screen.getByText(/Request sent/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the "sent" line when sessionStorage is blocked', async () => {
    stubFetch({ ok: true, body: { ok: true } });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: 'Request access' }));
    await waitFor(() => expect(screen.getByText(/Request sent/)).toBeTruthy());
    vi.restoreAllMocks();
  });

  it('shows the translated rate-limit message on a 429 and keeps the button', async () => {
    stubFetch({ ok: false, status: 429, body: { error: 'rate limited' } });
    renderButton();
    fireEvent.click(screen.getByRole('button', { name: 'Request access' }));
    await waitFor(() => expect(screen.getByText(i18next.t('errors.status.tooManyRequests', { ns: 'app' }))).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Request access' })).toBeTruthy();
  });

  it('scopes remembered "sent" state per user account across account switches', async () => {
    stubFetch({ ok: true, body: { ok: true } });
    const first = renderButton();
    fireEvent.click(screen.getByRole('button', { name: 'Request access' }));
    await waitFor(() => expect(screen.getByText(/Request sent/)).toBeTruthy());
    first.unmount();

    authUser.id = 'user-b';
    const second = renderButton();
    expect(screen.getByRole('button', { name: 'Request access' })).toBeTruthy();
    expect(screen.queryByText(/Request sent/)).toBeNull();
    second.unmount();

    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    authUser.id = 'user-a';
    const pageA = render(
      <QueryClientProvider client={queryClient}>
        <RequestPageAccessButton space="docs" pageId="p-1" />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Request access' }));
    await waitFor(() => expect(screen.getByText(/Request sent/)).toBeTruthy());
    pageA.unmount();

    authUser.id = 'user-b';
    render(
      <QueryClientProvider client={queryClient}>
        <RequestPageAccessButton space="docs" pageId="p-1" />
      </QueryClientProvider>,
    );
    expect(screen.getByRole('button', { name: 'Request access' })).toBeTruthy();
  });

  it('captures the requesting account before await so an in-flight account switch without unmount does not mark the new account', async () => {
    let resolveFetch!: (res: unknown) => void;
    const fetchMock = vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const view = render(
      <QueryClientProvider client={queryClient}>
        <RequestAccessButton space="docs" />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Request access' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // Account switches in-place before the POST settles.
    authUser.id = 'user-b';
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <RequestAccessButton space="docs" />
      </QueryClientProvider>,
    );

    resolveFetch({ ok: true, status: 202, statusText: '', json: () => Promise.resolve({ ok: true }) });
    await waitFor(() => expect(sessionStorage.getItem('folio:access-request:user-a:docs')).toBe('1'));
    expect(sessionStorage.getItem('folio:access-request:user-b:docs')).toBeNull();
    expect(screen.getByRole('button', { name: 'Request access' })).toBeTruthy();
  });

  it('explains a 409 in its own words instead of surfacing the server error', async () => {
    stubFetch({ ok: false, status: 409, body: { error: 'you already have access to this space' } });
    renderButton();

    fireEvent.click(screen.getByRole('button', { name: 'Request access' }));

    await waitFor(() => expect(screen.getByText(/You already have access to this space/)).toBeTruthy());
    expect(screen.queryByText(/you already have access to this space\./)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
