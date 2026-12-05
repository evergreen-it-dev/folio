// @vitest-environment jsdom
/** A failed run leaves its reason in the thread, and a chat on another model than the selected one says so. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { ToastProvider } from '../ui/Toast';
import '../i18n/register';
import { AssistantPanel } from './AssistantPanel';
import { runErrorText } from './runError';

const runState = vi.hoisted(() => ({ runError: null as null | { conversationId: string | null; detail?: string; httpStatus?: number } }));

vi.mock('./runState', () => ({
  useAssistantRun: () => ({
    activeRun: null,
    streamText: '',
    step: null,
    isRunning: false,
    reconnecting: false,
    lastMessage: null,
    runError: runState.runError,
    start: vi.fn(),
    stop: vi.fn(),
    setPanelOpen: () => {},
  }),
}));

const SETTINGS = {
  provider: 'CURSOR',
  model: 'minimax:MiniMax-M3',
  apiKeyConfigured: true,
  apiKeySource: 'personal',
  apiKeyName: 'k',
  personalKeysAllowed: true,
  encryptionAvailable: true,
  runtimeAvailable: true,
  cursorRuntimeAvailable: true,
  routeProvider: 'minimax',
  routeModel: 'MiniMax-M3',
  providers: [],
};

const json = (body: unknown): Response => ({ ok: true, status: 200, json: () => Promise.resolve(body) }) as Response;

beforeEach(async () => {
  await i18next.changeLanguage('en');
  sessionStorage.clear();
  localStorage.clear();
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/assistant/settings') return json(SETTINGS);
      if (url.startsWith('/api/assistant/chat')) {
        return json({
          conversationId: 'c1',
          title: 't',
          model: 'minimax:MiniMax-M2',
          routeModel: 'MiniMax-M2',
          messages: [{ id: 'm1', role: 'user', content: 'hello there', createdAt: '2026-01-01T00:00:00Z' }],
        });
      }
      if (url === '/api/assistant/conversations') return json({ items: [] });
      return json({});
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  runState.runError = null;
});

function renderPanel() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter>
          <AssistantPanel open onClose={() => {}} />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('assistant panel notices', () => {
  it('shows the provider reason as an error bubble in the thread', async () => {
    runState.runError = { conversationId: 'c1', httpStatus: 400, detail: 'MiniMax returned HTTP 400: model needs adaptive thinking' };
    renderPanel();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('The model provider rejected the request (400): model needs adaptive thinking');
    expect(await screen.findByText('hello there')).toBeTruthy();
  });

  it('says which model the open chat uses when it differs from the selected one', async () => {
    renderPanel();
    expect(await screen.findByText('This chat uses MiniMax-M2. Start a new chat to use MiniMax-M3.')).toBeTruthy();
  });

  it('maps statuses to short messages', () => {
    const t = (key: string, options?: Record<string, unknown>) => i18next.t(key, { ns: 'app', ...options });
    expect(runErrorText(t, { httpStatus: 429 })).toContain('Rate limited');
    expect(runErrorText(t, { httpStatus: 404 })).toBe('Model not found on the server.');
    expect(runErrorText(t, {})).toContain("Couldn't get a reply");
  });
});
