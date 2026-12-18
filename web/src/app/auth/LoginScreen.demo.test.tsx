// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import type { AuthState, DemoInfo } from '@shared/contracts';
import { LoginScreen } from './LoginScreen';
import { DemoBanner } from '../DemoBanner';

beforeEach(async () => {
  await i18next.changeLanguage('en');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const DEMO: DemoInfo = {
  resetHours: 6,
  accounts: [
    { email: 'editor@demo.example', password: 'demo-pass-1', name: 'Dana Editor', role: 'Editor', description: 'Editor in Engineering and Product' },
    { email: 'viewer@demo.example', password: 'demo-pass-2', name: 'Vik Viewer', role: 'Viewer', description: 'Read-only access' },
  ],
};

function stubLogin() {
  const fn = vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function renderLogin(props: { demo?: DemoInfo; onDone?: () => void }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <LoginScreen onDone={props.onDone ?? (() => {})} google={false} demo={props.demo} />
    </QueryClientProvider>,
  );
}

const trackMock = vi.hoisted(() => vi.fn());
const trackOnceMock = vi.hoisted(() => vi.fn());
vi.mock('../../analytics', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../analytics')>()), track: trackMock, trackOnce: trackOnceMock }));

describe('LoginScreen: public demo', () => {
  beforeEach(() => {
    trackMock.mockClear();
    trackOnceMock.mockClear();
  });

  it('an ordinary instance shows no demo block and the form leads', () => {
    stubLogin();
    renderLogin({});
    expect(screen.queryByText('Try the Folio demo')).toBeNull();
    expect(screen.getByLabelText('Email')).toBeTruthy();
    expect(trackOnceMock).not.toHaveBeenCalled();
  });

  it('demo mode with no accounts is an ordinary screen', () => {
    stubLogin();
    renderLogin({ demo: { accounts: [], resetHours: 24 } });
    expect(screen.queryByText('Try the Folio demo')).toBeNull();
    expect(screen.getByLabelText('Email')).toBeTruthy();
  });

  it('leads with the demo account button and hides the email form until asked', () => {
    stubLogin();
    renderLogin({ demo: DEMO });
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Try the Folio demo');
    expect(screen.getByText('Continue with the demo account')).toBeTruthy();
    expect(screen.getByText(/You sign in as Dana Editor/).textContent).toContain('Editor in Engineering and Product');
    expect(screen.queryByLabelText('Email')).toBeNull();
    expect(trackOnceMock).toHaveBeenCalledWith('demo_login_screen_view', 'login');

    fireEvent.click(screen.getByRole('button', { name: 'Log in with email' }));
    const email = screen.getByLabelText('Email') as HTMLInputElement;
    expect(email).toBeTruthy();
    expect(document.activeElement).not.toBe(email); // no autofocus on the demo
    // The dark demo card leads, so the form's Log in button is the outlined one.
    const submit = screen.getByRole('button', { name: 'Log in' });
    expect(submit.className).toContain('border-neutral-900');
    expect(submit.className).not.toContain('bg-[#141414]');
  });

  it('says the demo starts fresh every day when it resets every 24 hours', () => {
    stubLogin();
    renderLogin({ demo: { ...DEMO, resetHours: 24 } });
    expect(screen.getByText('It starts fresh every day, so click around freely.')).toBeTruthy();
  });

  it('lists the other accounts below the main button', () => {
    stubLogin();
    renderLogin({ demo: DEMO });
    expect(screen.getByRole('button', { name: 'Sign in as Vik Viewer' })).toBeTruthy();
    expect(screen.getByText('Read-only access')).toBeTruthy();
  });

  it('shows the Handbook card only when the server has the public site', async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({}) });
    vi.stubGlobal('fetch', fetchFn);
    renderLogin({ demo: DEMO });
    const link = await screen.findByRole('link', { name: /Read the Folio Handbook/ });
    expect(link.getAttribute('href')).toBe('/public/folio-handbook');
    expect(fetchFn).toHaveBeenCalledWith('/api/public/spaces/folio-handbook');
    cleanup();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 404 }));
    renderLogin({ demo: DEMO });
    await Promise.resolve();
    expect(screen.queryByRole('link', { name: /Read the Folio Handbook/ })).toBeNull();
  });

  it('a click on the main button fills the email and password, signs in and reports the click', async () => {
    const fetchFn = stubLogin();
    const onDone = vi.fn();
    renderLogin({ demo: DEMO, onDone });

    fireEvent.click(screen.getByText('Continue with the demo account'));

    expect(trackMock).toHaveBeenCalledWith('demo_login_card_click', { account: 'editor' });
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const call = fetchFn.mock.calls.find(([url]) => url === '/api/auth/login') as unknown as [string, { body: string }];
    expect(JSON.parse(call[1].body)).toEqual({ email: 'editor@demo.example', password: 'demo-pass-1' });
    expect(trackMock).toHaveBeenCalledWith('demo_login', { account: 'editor' });
  });
});

describe('DemoBanner', () => {
  function renderBanner(state: Partial<AuthState> | undefined) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    if (state) client.setQueryData(['auth', 'state'], { needsSetup: false, user: null, memberships: {}, google: false, ...state });
    return render(
      <QueryClientProvider client={client}>
        <DemoBanner />
      </QueryClientProvider>,
    );
  }

  it('shows nothing outside demo mode', () => {
    const fetchFn = stubLogin();
    renderBanner({});
    expect(screen.queryByRole('status')).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled(); // reads the cache only
  });

  it('shows the strip with the reset interval in demo mode', () => {
    renderBanner({ demo: { accounts: [], resetHours: 1 } });
    expect(screen.getByRole('status').textContent).toBe("Public demo · shared login · data resets every hour · don't enter personal data or API keys");
  });

  it('shows the strip without a number when the interval is unknown', () => {
    renderBanner({ demo: { accounts: [], resetHours: null } });
    expect(screen.getByRole('status').textContent).toBe("Public demo · shared login · data is reset regularly · don't enter personal data or API keys");
  });
});
