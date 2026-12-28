// @vitest-environment jsdom
/**
 * Two people, one after the other, in one tab. What Ann was shown is in many caches of the document (previews, embedded
 * notes, the link picker, react-query), so the document is loaded again as soon as her account is no longer the one that
 * is signed in, and nothing is drawn until then.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import i18next from 'i18next';
import type { User } from '@shared/contracts';

const person = (id: string, name: string): User => ({ id, email: `${id}@example.com`, name, isAdmin: false, createdAt: '2026-01-01T00:00:00.000Z', username: id });
const ANN = person('ann', 'Ann Lee');
const BOB = person('bob', 'Bob Ray');
const SECRET = 'Severance budget 2027';

let session: User | null;
const reload = vi.fn();
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

async function server(input: unknown, init?: RequestInit): Promise<Response> {
  const { pathname } = new URL(String(input), 'http://localhost');
  if (pathname === '/api/auth/state') return reply(200, { needsSetup: false, user: session, memberships: {}, google: false });
  if (pathname === '/api/auth/logout') {
    session = null;
    return reply(200, { ok: true });
  }
  if (pathname === '/api/auth/login') {
    session = (JSON.parse(String(init?.body)) as { email: string }).email === BOB.email ? BOB : ANN;
    return reply(200, { user: session });
  }
  if (pathname === '/api/me/stars') return reply(200, { spaces: [], pages: [], emojis: [] });
  if (pathname === '/api/invite/TOKEN') return reply(200, { valid: true, invitedBy: 'Eve', email: null, spaces: [] });
  // The answers about spaces of anybody but Ann never arrive: a slow network.
  if (session?.id !== 'ann') return new Promise(() => {});
  return reply(200, { spaces: [{ slug: 'hr', name: SECRET, myRole: 'admin' }] });
}

/** A freshly loaded document: every module is evaluated again. */
async function open(path = '/') {
  vi.resetModules();
  const { AuthProvider, useAuth } = await import('./AuthProvider');
  const { AcceptInviteView } = await import('../invites/AcceptInviteView');
  const { SettingsProvider } = await import('../settings');
  const { ToastProvider } = await import('../ui/Toast');
  const { CompareProvider } = await import('../compare/CompareProvider');
  const { useCompare } = await import('../compare/compareContext');
  const { addRecent, useRecents } = await import('../recents');
  const { api, UNAUTHORIZED_EVENT } = await import('../api');
  await import('../i18n/register');
  await i18next.changeLanguage('en');
  /** Every title the two lists were drawn with, and what adds a page to both. */
  const lists = { drawn: [] as string[], add: (_title: string): void => undefined };
  function Lists() {
    const compare = useCompare();
    const [recents, setRecents] = useRecents();
    lists.drawn.push(...[...compare.items, ...recents].map((item) => item.title));
    lists.add = (title) => {
      const id = title.replaceAll(' ', '-');
      compare.add({ pageId: id, space: 'eng', title });
      setRecents((list) => addRecent(list, { space: 'eng', id, title }));
    };
    return null;
  }
  function App() {
    const { user, logout } = useAuth();
    const { data } = useQuery({ queryKey: ['spaces'], queryFn: api.listSpaces });
    return (
      <>
        <p>signed in: {user.id}</p>
        <button type="button" onClick={logout}>
          leave
        </button>
        <ul>{data?.spaces.map((s) => <li key={s.slug}>{s.name}</li>)}</ul>
      </>
    );
  }
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })}>
      <SettingsProvider>
        <ToastProvider><MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/invite/:token" element={<AcceptInviteView />} />
            <Route path="*" element={<AuthProvider><CompareProvider><App /><Lists /></CompareProvider></AuthProvider>} />
          </Routes>
        </MemoryRouter></ToastProvider>
      </SettingsProvider>
    </QueryClientProvider>,
  );
  return { lists, unauthorized: () => act(() => void window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))) };
}

async function signIn(email: string) {
  fireEvent.change(await screen.findByLabelText('Email'), { target: { value: email } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct horse' } });
  fireEvent.submit(screen.getByLabelText('Password').closest('form')!);
}

const LISTS = ['folio:recents', 'folio:compare'];
/** Without an owner: as 0.4.18 stored them. */
function storeLists(owner?: string) {
  for (const key of LISTS) localStorage.setItem(owner ? `${key}:${owner}` : key, JSON.stringify([{ space: 'hr', id: 'S', pageId: 'S', title: SECRET }]));
}
const keptLists = () => Object.keys(localStorage).filter((key) => LISTS.some((list) => key.startsWith(list)));

beforeEach(() => {
  localStorage.clear();
  session = ANN;
  reload.mockReset();
  vi.stubGlobal('fetch', vi.fn(server));
  vi.stubGlobal('location', { ...window.location, reload });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the document Ann used', () => {
  beforeEach(() => storeLists('ann'));

  it('is loaded again when she signs out, without the titles of her pages', async () => {
    await open();
    await screen.findByText(SECRET);
    fireEvent.click(screen.getByRole('button', { name: 'leave' }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(screen.queryByLabelText('Password')).toBeNull(); // nobody can sign in to the old document
    expect(document.body.textContent).not.toContain(SECRET);
    expect(keptLists()).toEqual([]);
  });

  it('is loaded again when her session ends by itself', async () => {
    const { unauthorized } = await open();
    await screen.findByText(SECRET);
    session = null;
    unauthorized();
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(screen.queryByLabelText('Password')).toBeNull();
    expect(keptLists()).toEqual([]);
  });

  it('is loaded again when another tab signed Bob in, and draws nothing for him before', async () => {
    const { unauthorized } = await open();
    await screen.findByText(SECRET);
    const drawn: string[] = [];
    const observer = new MutationObserver(() => drawn.push(document.body.textContent ?? ''));
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    session = BOB;
    unauthorized();
    await waitFor(() => expect(reload).toHaveBeenCalled());
    observer.disconnect();
    expect(drawn.filter((text) => text.includes('signed in: bob'))).toEqual([]);
    expect(keptLists()).toEqual([]);
  });

  it('is loaded again when she signs out on an invitation', async () => {
    await open('/invite/TOKEN');
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(screen.queryByRole('textbox')).toBeNull(); // nor can anybody accept the invitation in it
    expect(keptLists()).toEqual([]);
  });

  it('is loaded again even when local storage never answers', async () => {
    vi.stubGlobal('indexedDB', { open: () => ({}), databases: async () => [] });
    const { unauthorized } = await open();
    await screen.findByText(SECRET);
    session = null;
    unauthorized();
    await waitFor(() => expect(document.body.textContent).not.toContain(SECRET));
    await waitFor(() => expect(reload).toHaveBeenCalled(), { timeout: 5_000 });
  }, 10_000);

  it('stays, with her lists, while she is signed in', async () => {
    const { lists, unauthorized } = await open();
    await screen.findByText(SECRET);
    unauthorized(); // one refused request; the session itself is fine
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.getByText(SECRET)).toBeTruthy();
    expect(reload).not.toHaveBeenCalled();
    expect(keptLists()).toEqual(['folio:recents:ann', 'folio:compare:ann']);
    expect(lists.drawn).toContain(SECRET);
  });
});

// Single sign-on comes back to a new document: nobody was seen signed out, and Bob is the first account in it.
it.each([['of Ann', 'ann'], ['of nobody known', undefined]])('Bob, the first account of a document, is never shown the lists %s', async (_, owner) => {
  storeLists(owner);
  session = BOB;
  const { lists } = await open();
  await screen.findByText('signed in: bob');
  expect(lists.drawn).toEqual([]);
  expect(keptLists()).toEqual([]);
  expect(reload).not.toHaveBeenCalled();
});

it('a tab of Ann that is still open and a tab of Bob never see the lists of each other', async () => {
  const setItem = Storage.prototype.setItem;
  // What the browser does for the other tabs.
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    setItem.call(this, key, value);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue: value }));
  });
  const ann = await open();
  await screen.findByText('signed in: ann');
  session = BOB;
  const bob = await open();
  await screen.findByText('signed in: bob');

  act(() => bob.lists.add('Plan of Bob'));
  expect(bob.lists.drawn).toContain('Plan of Bob');
  expect.soft(ann.lists.drawn).not.toContain('Plan of Bob');
  act(() => ann.lists.add('Budget of Ann'));
  expect(ann.lists.drawn).toContain('Budget of Ann');
  expect.soft(bob.lists.drawn).not.toContain('Budget of Ann');

  cleanup();
  const later = await open();
  await screen.findByText('signed in: bob');
  expect([...new Set(later.lists.drawn)]).toEqual(['Plan of Bob']);
  expect(keptLists()).toEqual(['folio:compare:bob', 'folio:recents:bob']);
  expect(JSON.stringify({ ...localStorage })).not.toContain('Budget of Ann');
});

it.each(['ann', undefined])('a first sign-in does not load the document again, and finds no lists of an earlier session (%s)', async (owner) => {
  storeLists(owner);
  session = null;
  await open();
  await screen.findByLabelText('Password');
  expect(keptLists()).toEqual([]);
  await signIn(BOB.email);
  await screen.findByText('signed in: bob');
  expect(reload).not.toHaveBeenCalled();
});
