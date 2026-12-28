// @vitest-environment jsdom
/**
 * R23 tail — child navigation in the public share view. What must hold, per
 * the round's checklist: the payload's subtree renders as a compact tree,
 * navigating it stays inside /share/:token (client routing + the ?page=
 * fetch, never a session route), the current page is highlighted, and a
 * child arrives read-only.
 *
 * The heavy leaf surfaces (markdown renderer, CM6 editor, excalidraw) are
 * mocked — they have their own suites; this one is about the share shell's
 * routing/fetch/navigation behavior around them.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import type { SharedPagePayload } from '@shared/contracts';

vi.mock('../../markdown', () => ({
  Markdown: ({ markdown }: { markdown: string }) => <div data-testid="markdown-body">{markdown}</div>,
}));
vi.mock('../../editor', () => ({
  // data-readonly exposes the prop the fix/doc-share-role tests below assert
  // on — every other existing test only checks for the testid's presence.
  PageEditor: ({ readOnly }: { readOnly?: boolean }) => (
    <div data-testid="page-editor" data-readonly={readOnly ? 'true' : 'false'} />
  ),
}));
vi.mock('../../diagrams', () => ({
  BoardEditor: () => <div data-testid="board-editor" />,
}));

const { SharedPageView } = await import('./SharedPageView');

beforeAll(async () => {
  await i18next.changeLanguage('en');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const CHILDREN = [
  {
    id: 'c1',
    space: 'sp',
    path: 'manual/chapter.md',
    title: 'Chapter one',
    children: [{ id: 'g1', space: 'sp', path: 'manual/chapter/deep.md', title: 'Deep', children: [] }],
  },
  { id: 'b1', space: 'sp', path: 'manual/board.excalidraw.svg', title: 'Board', children: [] },
];

function docPayload(overrides: Partial<SharedPagePayload['page']>, extra: Partial<SharedPagePayload> = {}): SharedPagePayload {
  return {
    mode: 'view',
    spaceName: 'Space',
    page: {
      id: 'root1',
      space: 'sp',
      path: 'manual.md',
      title: 'Manual',
      kind: 'doc',
      markdown: '# Manual\n\nRoot body.',
      status: 'ok',
      updatedAt: '2026-08-27T00:00:00Z',
      ...overrides,
    } as SharedPagePayload['page'],
    ...extra,
  };
}

const WITH_TREE: Partial<SharedPagePayload> = { children: CHILDREN, rootPageId: 'root1' };

/** Routes fetch by full URL — the same stub-fetch idiom as PageTree.test.tsx, keyed per endpoint. */
function stubFetchByUrl(payloads: Record<string, SharedPagePayload>) {
  const fetchMock = vi.fn((input: unknown) => {
    const url = String(input);
    const payload = payloads[url];
    if (!payload) {
      return Promise.resolve({ ok: false, status: 404, statusText: '', json: () => Promise.resolve({ error: 'share link not found' }) });
    }
    return Promise.resolve({ ok: true, status: 200, statusText: '', json: () => Promise.resolve(payload) });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderShare(initialPath: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/share/:token" element={<SharedPageView />} />
          <Route path="/share/:token/p/:pageId" element={<SharedPageView />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('SharedPageView — product mark', () => {
  it('offers a "What is Folio?" badge with the tagline and a followable link to the product site', async () => {
    stubFetchByUrl({ '/api/share/t1': docPayload({}) });
    renderShare('/share/t1');
    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    expect(screen.getByRole('link', { name: 'What is Folio?' })).toBeTruthy();
    expect(screen.getByText('AI-friendly wiki for modern teams')).toBeTruthy();
    const site = screen.getByRole('link', { name: 'foliowiki.online' });
    expect(site.getAttribute('href')).toBe('https://foliowiki.online');
    expect(site.getAttribute('rel') ?? '').not.toContain('nofollow');
  });
});

describe('SharedPageView — copying', () => {
  /** Selects `html` on the shared page, copies, and returns what the page put on the clipboard. */
  async function copy(html: string, handled = false) {
    stubFetchByUrl({ '/api/share/t1': docPayload({}) });
    renderShare('/share/t1');
    const body = await screen.findByTestId('markdown-body');
    body.innerHTML = html;
    return copyAll(body, handled);
  }

  function copyAll(body: HTMLElement, handled = false) {
    document.getSelection()!.selectAllChildren(body);
    const data: Record<string, string> = {};
    const event = Object.assign(new Event('copy', { bubbles: true, cancelable: true }), {
      clipboardData: { setData: (type: string, value: string) => void (data[type] = value) },
    });
    if (handled) event.preventDefault();
    body.dispatchEvent(event);
    return { data, event };
  }

  it('leaves the token of the link out of every address', async () => {
    const { data, event } = await copy(
      '<p>Plan <img src="/files/sp/a.png?share=t1"> <a href="/files/sp/r.pdf?share=t1#p2">report</a> <a href="/login?returnTo=%2Fshare%2Ft1">Sign in</a> <a href="/share/t1/p/c1">child</a> <a href="/s/sp/p/9#h">page</a> <a href="https://example.com/?q=1">site</a></p>',
    );
    const { origin } = window.location;
    expect(data['text/html']).toBe(
      `<p>Plan <img src="${origin}/files/sp/a.png"> <a href="${origin}/files/sp/r.pdf">report</a> <a href="${origin}/login">Sign in</a> <a href="${origin}/share/[token]/p/c1">child</a> <a href="${origin}/s/sp/p/9#h">page</a> <a href="https://example.com/?q=1">site</a></p>`,
    );
    expect(data['text/plain']).toContain('report');
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves the token out of the background of a canvas group', async () => {
    // The canvas waits for a size, which jsdom does not have.
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const sizes = (['clientWidth', 'clientHeight'] as const).map((name) => vi.spyOn(HTMLElement.prototype, name, 'get').mockReturnValue(800));
    const canvas = {
      document: { nodes: [{ id: 'g', type: 'group', x: 0, y: 0, width: 400, height: 300, label: 'Phase 1', background: 'map (1).png' }], edges: [] },
      warnings: [],
      files: {},
      backgrounds: { g: { status: 'file', path: 'map (1).png' } },
    };
    stubFetchByUrl({ '/api/share/tk77': docPayload({ kind: 'canvas', path: 'plan.canvas', markdown: undefined, canvas } as never) });
    const { container } = renderShare('/share/tk77');
    await waitFor(() => expect(container.querySelector<HTMLElement>('.folio-canvas-group')?.style.backgroundImage).toContain('?share=tk77'));
    sizes.forEach((size) => size.mockRestore());
    const { data } = copyAll(container);
    expect(data['text/html']).toContain('/files/sp/map%20(1).png');
    expect(data['text/html']).not.toContain('tk77');
  });

  it('leaves the token of a shared artifact out of its frame and its link', async () => {
    const secret = 'eyJwIjoiYSJ9.bWFj-X_1';
    const artifact = { type: 'html', entry: 'index.html', src: `/art/${secret}/index.html`, capabilities: [], files: [], warnings: [], stateServer: false };
    stubFetchByUrl({ '/api/share/tk77': docPayload({ kind: 'artifact', path: 'dash.artifact', markdown: undefined, artifact } as never) });
    const { container } = renderShare('/share/tk77');
    await waitFor(() => expect(container.querySelector(`iframe[src*="${secret}"]`)).toBeTruthy());
    // The frame alone, without anything that holds the token of the share link.
    const frame = container.querySelector('iframe')!.parentElement!;
    for (const { data } of [copyAll(frame), copyAll(container)]) {
      expect(data['text/html']).toContain('/art/[token]/index.html');
      expect(data['text/html']).not.toContain(secret);
      expect(data['text/html']).not.toContain('tk77');
    }
  });

  it('leaves a bare token out, and the links of others as they are', async () => {
    const { data } = await copy('<p data-key="t1"><a href="//cdn.example.com/x">a</a><a href="https://museum.example.com/art/monet/lilies?room=2">b</a></p>');
    expect(data['text/html']).toBe('<p data-key="[token]"><a href="//cdn.example.com/x">a</a><a href="https://museum.example.com/art/monet/lilies?room=2">b</a></p>');
  });

  it('leaves a copy alone that the editor has already written', async () => {
    expect((await copy('<a href="/files/sp/r.pdf?share=t1">report</a>', true)).data).toEqual({});
  });

  it('leaves a copy without such an address to the browser', async () => {
    const { data, event } = await copy('<p>Plan <a href="/s/sp/p/1">page</a></p>');
    expect(data).toEqual({});
    expect(event.defaultPrevented).toBe(false);
  });
});

describe('SharedPageView — subtree navigation', () => {
  it('renders the compact tree next to the root page, root row highlighted, child rows linking under /share/:token', async () => {
    stubFetchByUrl({ '/api/share/t1': docPayload({}, WITH_TREE) });
    renderShare('/share/t1');

    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    expect(screen.getByTestId('markdown-body').textContent).toContain('Root body.');

    // Two nav copies exist (sm+ aside and the <md <details>) — assert on the aside's.
    const nav = screen.getAllByRole('navigation', { name: 'Pages' })[0];
    const links = Array.from(nav.querySelectorAll('a'));
    const hrefs = links.map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('/share/t1'); // the root row
    expect(hrefs).toContain('/share/t1/p/c1');
    expect(hrefs).toContain('/share/t1/p/g1'); // grandchild nested in, not flattened away
    expect(hrefs).toContain('/share/t1/p/b1');

    const current = links.find((a) => a.getAttribute('aria-current') === 'page');
    expect(current?.getAttribute('href')).toBe('/share/t1'); // root highlighted
    expect(current?.textContent).toContain('Manual'); // labeled with the ROOT page's title
  });

  it('clicking a child navigates client-side, fetches ?page=<id>, shows the child, and moves the highlight', async () => {
    const fetchMock = stubFetchByUrl({
      '/api/share/t1': docPayload({}, WITH_TREE),
      '/api/share/t1?page=c1': docPayload(
        { id: 'c1', path: 'manual/chapter.md', title: 'Chapter one', markdown: '# Chapter\n\nChild body.' },
        WITH_TREE,
      ),
    });
    renderShare('/share/t1');
    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());

    const nav = screen.getAllByRole('navigation', { name: 'Pages' })[0];
    fireEvent.click(Array.from(nav.querySelectorAll('a')).find((a) => a.getAttribute('href') === '/share/t1/p/c1')!);

    await waitFor(() => expect(screen.getByTestId('markdown-body').textContent).toContain('Child body.'));
    expect(fetchMock).toHaveBeenCalledWith('/api/share/t1?page=c1');

    const after = screen.getAllByRole('navigation', { name: 'Pages' })[0];
    const current = Array.from(after.querySelectorAll('a')).find((a) => a.getAttribute('aria-current') === 'page');
    expect(current?.getAttribute('href')).toBe('/share/t1/p/c1');
    // Nav is still there on the child page (the payload re-carries the subtree).
    expect(Array.from(after.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toContain('/share/t1');
  });

  it('a deep link straight to a child works, and its read-only pill reflects the server-forced view mode', async () => {
    stubFetchByUrl({
      '/api/share/t1?page=c1': docPayload(
        { id: 'c1', path: 'manual/chapter.md', title: 'Chapter one', markdown: '# Chapter\n\nDeep-linked child.' },
        WITH_TREE,
      ),
    });
    renderShare('/share/t1/p/c1');

    await waitFor(() => expect(screen.getByTestId('markdown-body').textContent).toContain('Deep-linked child.'));
    expect(screen.getByText(/View only/)).toBeTruthy();
    // Root row falls back to the generic label — the child payload doesn't carry the root's title.
    const nav = screen.getAllByRole('navigation', { name: 'Pages' })[0];
    const rootRow = Array.from(nav.querySelectorAll('a')).find((a) => a.getAttribute('href') === '/share/t1');
    expect(rootRow?.textContent).toContain('Root page');
  });

  it('a child BOARD renders the static view (never BoardEditor — its share plumbing saves the ROOT page)', async () => {
    stubFetchByUrl({
      '/api/share/t1?page=b1': docPayload(
        { id: 'b1', path: 'manual/board.excalidraw.svg', title: 'Board', kind: 'board', markdown: undefined, svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' },
        WITH_TREE,
      ),
    });
    renderShare('/share/t1/p/b1');

    await waitFor(() => expect(screen.getByRole('img', { name: 'Board' })).toBeTruthy());
    expect(screen.queryByTestId('board-editor')).toBeNull();
  });

  it('a single-page share (no children in the payload) renders no navigation at all — the pre-R23 layout', async () => {
    stubFetchByUrl({ '/api/share/t1': docPayload({}) });
    renderShare('/share/t1');

    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    expect(screen.queryByRole('navigation')).toBeNull();
  });
});

/**
 * Fix/doc-share-role: an 'edit' share link's own `mode` is a STATIC verdict
 * from GET /api/share/:token, decoupled from whatever a logged-in visitor's
 * OWN session actually grants — the doc half of the bug already fixed for
 * boards (fix/share-identity). These stub BOTH GET /api/auth/state and
 * GET /api/pages/:id/my-role directly (stubFetchByUrl above only knows the
 * SharedPagePayload shape, not these two), so they use their own fetch stub.
 */
function stubFetch(routes: Record<string, unknown>) {
  const fetchMock = vi.fn((input: unknown) => {
    const url = String(input);
    if (!(url in routes)) {
      return Promise.resolve({ ok: false, status: 404, statusText: '', json: () => Promise.resolve({ error: 'not found' }) });
    }
    return Promise.resolve({ ok: true, status: 200, statusText: '', json: () => Promise.resolve(routes[url]) });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function editPayload(overrides: Partial<SharedPagePayload['page']> = {}): SharedPagePayload {
  return docPayload(overrides, { mode: 'edit' });
}

function authStatePayload(user: unknown) {
  return { needsSetup: false, user, memberships: {}, google: false };
}

describe('SharedPageView — doc edit link resolves the REAL role, not the link\'s own static mode', () => {
  it('a session that only grants viewer access forces the doc editor read-only, even though the share link itself says edit', async () => {
    stubFetch({
      '/api/share/t1': editPayload(),
      '/api/auth/state': authStatePayload({ id: 'u1', email: 'viewer@example.com', name: 'Maria', isAdmin: false, createdAt: '2026-01-01T00:00:00Z' }),
      '/api/pages/root1/my-role': { role: 'viewer' },
    });
    renderShare('/share/t1');

    await waitFor(() => expect(screen.getByTestId('page-editor')).toBeTruthy());
    expect(screen.getByTestId('page-editor').getAttribute('data-readonly')).toBe('true');
  });

  it('a logged-in user with real EDITOR access keeps their own session role — the share link\'s edit mode still works', async () => {
    stubFetch({
      '/api/share/t1': editPayload(),
      '/api/auth/state': authStatePayload({ id: 'u2', email: 'editor@example.com', name: 'Oleh', isAdmin: false, createdAt: '2026-01-01T00:00:00Z' }),
      '/api/pages/root1/my-role': { role: 'editor' },
    });
    renderShare('/share/t1');

    await waitFor(() => expect(screen.getByTestId('page-editor')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('page-editor').getAttribute('data-readonly')).toBe('false'));
  });

  it('a genuinely anonymous guest (no session) keeps working exactly as before — no session role to ask for, the link\'s own edit mode wins', async () => {
    stubFetch({
      '/api/share/t1': editPayload(),
      '/api/auth/state': authStatePayload(null),
    });
    renderShare('/share/t1');

    await waitFor(() => expect(screen.getByTestId('page-editor')).toBeTruthy());
    expect(screen.getByTestId('page-editor').getAttribute('data-readonly')).toBe('false');
  });
});

describe('SharedPageView — own account', () => {
  function stubLocation() {
    const replace = vi.fn();
    vi.stubGlobal('location', { ...window.location, hash: '#sec', replace });
    return replace;
  }

  it('replaces the location with the in-app page URL and shows no guest view when the payload carries ownAccess', async () => {
    const replace = stubLocation();
    stubFetchByUrl({ '/api/share/t1': docPayload({}, { ownAccess: { space: 'sp', pageId: 'root1' } }) });
    renderShare('/share/t1');

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/s/sp/p/root1#sec'));
    expect(screen.queryByTestId('markdown-body')).toBeNull();
  });

  it('?as=guest keeps the guest view even with ownAccess', async () => {
    const replace = stubLocation();
    stubFetchByUrl({ '/api/share/t1': docPayload({}, { ownAccess: { space: 'sp', pageId: 'root1' } }) });
    renderShare('/share/t1?as=guest');

    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    expect(replace).not.toHaveBeenCalled();
  });

  it('without ownAccess the guest view stays and the location is untouched', async () => {
    const replace = stubLocation();
    stubFetchByUrl({ '/api/share/t1': docPayload({}) });
    renderShare('/share/t1');

    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    expect(replace).not.toHaveBeenCalled();
  });
});

describe('SharedPageView — viewer states', () => {
  const viewerBase = { id: 'u1', name: 'Ada Lovelace', isInstanceAdmin: false, canAdministerSpace: false, hasSpaceRole: false, pageRestricted: false };

  it('A: anonymous sees "Sign in" with a return-to back to the share URL, and no banner', async () => {
    stubFetchByUrl({ '/api/share/t1': docPayload({}) });
    renderShare('/share/t1');
    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    const link = screen.getByRole('link', { name: 'Sign in' });
    expect(link.getAttribute('href')).toBe(`/login?returnTo=${encodeURIComponent('/share/t1')}`);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByText('Space')).toBeTruthy(); // breadcrumb space name
  });

  it('B: signed in without a role sees the guest banner, request access and My Folio', async () => {
    stubFetchByUrl({ '/api/share/t1': docPayload({}, { viewer: viewerBase }) });
    renderShare('/share/t1');
    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    expect(screen.queryByRole('link', { name: 'Sign in' })).toBeNull();
    expect(screen.getByText('As a guest · View only')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain("You don't have a role in the “Space” space yet.");
    expect(screen.getByRole('button', { name: 'Request access' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'My Folio' }).getAttribute('href')).toBe('/');
    expect(screen.getByLabelText('Signed in as Ada Lovelace').textContent).toBe('AL');
  });

  it('B: a pending request shows the disabled "Access requested" state', async () => {
    stubFetchByUrl({ '/api/share/t1': docPayload({}, { viewer: { ...viewerBase, accessRequestPending: true } }) });
    renderShare('/share/t1');
    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    const button = screen.getByRole('button', { name: 'Access requested' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it('C: an instance admin who is not a member sees the Admin badge and "Add me to the space"', async () => {
    stubFetchByUrl({ '/api/share/t1': docPayload({}, { viewer: { ...viewerBase, isInstanceAdmin: true, canAdministerSpace: true } }) });
    renderShare('/share/t1');
    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    expect(screen.getByText('Admin')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('not a member of the “Space” space');
    expect(screen.getByRole('button', { name: 'Add me to the space' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Manage space' }).getAttribute('href')).toBe('/admin/access?tab=spaces');
    expect(screen.queryByRole('button', { name: 'Request access' })).toBeNull();
  });

  it('C: "Add me" goes through the audited access endpoint as a viewer self-grant and shows a per-row error', async () => {
    const fetchMock = stubFetchByUrl({
      '/api/share/t1': docPayload({}, { viewer: { ...viewerBase, isInstanceAdmin: true, canAdministerSpace: true } }),
      '/api/access/bulk': { applied: [], errors: [{ userId: 'u1', space: 'sp', error: 'nope' }] } as unknown as SharedPagePayload,
    });
    renderShare('/share/t1');
    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Add me to the space' }));
    await waitFor(() => expect(screen.getByText('Could not add you to the space. Try again.')).toBeTruthy());
    const call = fetchMock.mock.calls.find(([url]) => String(url) === '/api/access/bulk') as unknown as [string, RequestInit] | undefined;
    expect(call).toBeTruthy();
    expect(JSON.parse(String(call![1].body))).toEqual({ changes: [{ userId: 'u1', space: 'sp', role: 'viewer' }], reason: 'share link' });
  });

  it('C is not offered to a space admin who already holds a role (it would rewrite that role): a restricted page asks its owner instead', async () => {
    stubFetchByUrl({
      '/api/share/t1': docPayload({}, { viewer: { ...viewerBase, canAdministerSpace: true, hasSpaceRole: true, pageRestricted: true } }),
    });
    renderShare('/share/t1');
    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Add me to the space' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Request access' })).toBeTruthy();
  });

  it('restricted page, instance admin: "Give myself access" posts the page self-grant and then opens the page in the account', async () => {
    const replace = vi.fn();
    vi.stubGlobal('location', { ...window.location, replace });
    const fetchMock = stubFetchByUrl({
      '/api/share/t1': docPayload({}, { viewer: { ...viewerBase, isInstanceAdmin: true, canAdministerSpace: true, pageRestricted: true } }),
      '/api/pages/root1/access/self-grant': { space: 'sp', pageId: 'root1' } as unknown as SharedPagePayload,
    });
    renderShare('/share/t1');
    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    expect(screen.getByRole('status').textContent).toContain('As a Folio admin you can give yourself access');
    expect(screen.queryByRole('button', { name: 'Add me to the space' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Request access' })).toBeNull();
    expect(screen.getByRole('link', { name: 'My Folio' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Give myself access' }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/s/sp/p/root1'));
    const call = fetchMock.mock.calls.find(([url]) => String(url) === '/api/pages/root1/access/self-grant') as unknown as [string, RequestInit] | undefined;
    expect(call![1].method).toBe('POST');
  });

  it('restricted page, member without page access: "Request access" posts a PAGE request, and a pending one shows "Request sent"', async () => {
    const fetchMock = stubFetchByUrl({
      '/api/share/t1': docPayload({}, { viewer: { ...viewerBase, hasSpaceRole: true, pageRestricted: true } }),
      '/api/access-requests': { request: { id: 'r1' } } as unknown as SharedPagePayload,
    });
    renderShare('/share/t1');
    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    expect(screen.getByRole('status').textContent).toContain('Request access and its owner will get the request');
    expect(screen.queryByRole('button', { name: 'Give myself access' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Request access' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Request sent' }) as HTMLButtonElement).disabled).toBe(true));
    const call = fetchMock.mock.calls.find(([url]) => String(url) === '/api/access-requests') as unknown as [string, RequestInit] | undefined;
    expect(JSON.parse(String(call![1].body))).toEqual({ space: 'sp', pageId: 'root1' });

    cleanup();
    stubFetchByUrl({ '/api/share/t1': docPayload({}, { viewer: { ...viewerBase, hasSpaceRole: true, pageRestricted: true, accessRequestPending: true } }) });
    renderShare('/share/t1');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Request sent' }) as HTMLButtonElement).disabled).toBe(true));
  });

  it('restricted page, no role in the space and not an admin: the space request (B) stays, with no page request', async () => {
    const fetchMock = stubFetchByUrl({
      '/api/share/t1': docPayload({}, { viewer: { ...viewerBase, pageRestricted: true } }),
      '/api/access-requests': { request: { id: 'r1' } } as unknown as SharedPagePayload,
    });
    renderShare('/share/t1');
    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    expect(screen.getByRole('status').textContent).toContain("You don't have a role in the “Space” space yet.");
    fireEvent.click(screen.getByRole('button', { name: 'Request access' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Access requested' })).toBeTruthy());
    const call = fetchMock.mock.calls.find(([url]) => String(url) === '/api/access-requests') as unknown as [string, RequestInit] | undefined;
    expect(JSON.parse(String(call![1].body))).toEqual({ space: 'sp' });
  });

  it('D: ?as=guest with own access shows the preview banner instead of redirecting', async () => {
    stubFetchByUrl({
      '/api/share/t1': docPayload({}, { viewer: viewerBase, ownAccess: { space: 'sp', pageId: 'root1' } }),
    });
    renderShare('/share/t1?as=guest');
    await waitFor(() => expect(screen.getByTestId('markdown-body')).toBeTruthy());
    expect(screen.getByRole('status').textContent).toContain('This is how a guest sees this page through this link.');
    expect(screen.getByRole('link', { name: 'Back to the page' }).getAttribute('href')).toBe('/s/sp/p/root1');
    expect(screen.getByRole('link', { name: 'Manage link' })).toBeTruthy();
  });
});
