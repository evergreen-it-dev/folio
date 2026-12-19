// @vitest-environment jsdom
/**
 * The 403 screen and the 404 screen used to be one view ("404" + a rights
 * hint + Request access). They are now two:
 *  - NotFound: the thing is not there. No hint about rights, no button.
 *  - NoAccess: it exists, the caller may not see it. A request-access button
 *    only when the caller has no role in the space; for a restricted page in
 *    a space they belong to it would only be answered with "you already have
 *    access", so the screen says who to ask instead.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import i18next from 'i18next';
import type { SpaceRole } from '@shared/contracts';
import { ApiError, api } from '../api';
import { NoAccess } from './NoAccess';
import { NotFound } from './NotFound';
import '../i18n/register';

// NoAccess only asks "what is my role in this space"; AuthProvider's real
// answer needs the whole auth bootstrap.
const role = vi.hoisted(() => ({ current: undefined as SpaceRole | undefined, admin: false }));
vi.mock('../auth/AuthProvider', () => ({
  useSpaceRole: () => role.current,
  useAuthOptional: () => ({ user: { id: 'u1', isAdmin: role.admin } }),
}));

beforeAll(async () => {
  await i18next.changeLanguage('en');
});

beforeEach(() => {
  role.current = undefined;
  role.admin = false;
});

afterEach(() => {
  sessionStorage.clear();
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderView(view: React.ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>{view}</MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('NoAccess', () => {
  it('offers to request access when the space exists and the caller has no role in it', () => {
    renderView(<NoAccess space="secret" />);
    expect(screen.getByRole('heading', { name: 'No access' })).toBeTruthy();
    expect(screen.getByText(/You don't have access to the space “secret”/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Request access' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go home' })).toBeTruthy();
    expect(screen.queryByText('404')).toBeNull();
  });

  it('for a restricted page inside a space the caller belongs to, offers a PAGE request (not a space request)', async () => {
    role.current = 'viewer';
    const create = vi.spyOn(api, 'createAccessRequest').mockResolvedValue({ ok: true });
    renderView(<NoAccess space="docs" page pageId="p1" />);
    expect(screen.getByText(/open only to specific people/)).toBeTruthy();
    const button = await screen.findByRole('button', { name: 'Request access' });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(create).toHaveBeenCalledWith('docs', 'p1'));
    await screen.findByText(/the page owner will see it/);
    expect(screen.getByRole('link', { name: 'Go home' })).toBeTruthy();
  });

  it('a page request sent from this tab still shows "request sent" after a reload, with no server lookup', async () => {
    role.current = 'viewer';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    sessionStorage.setItem('folio:access-request:u1:docs:p1', '1');
    renderView(<NoAccess space="docs" page pageId="p1" />);
    expect(screen.getByText(/the page owner will see it/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Request access' })).toBeNull();
    // Another page of the same space is not marked.
    cleanup();
    renderView(<NoAccess space="docs" page pageId="p2" />);
    expect(screen.getByRole('button', { name: 'Request access' })).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('unknown (a 404 to a non-member) says "not found or no access" and still offers the space request', () => {
    renderView(<NoAccess space="secret" unknown />);
    expect(screen.getByRole('heading', { name: 'Not found or no access' })).toBeTruthy();
    expect(screen.getByText(/The space “secret” doesn't exist, or you don't have access to it/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Request access' })).toBeTruthy();
  });

  it('an instance admin on a restricted page gets "Give myself access", which posts the self-grant', async () => {
    role.admin = true;
    const grant = vi.spyOn(api, 'selfGrantPageAccess').mockResolvedValue({ space: 'docs', pageId: 'p1' });
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    renderView(<NoAccess space="docs" page pageId="p1" />);
    expect(screen.getByText(/As a Folio admin you can give yourself access/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Request access' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Give myself access' }));
    await waitFor(() => expect(grant).toHaveBeenCalledWith('p1'));
    await waitFor(() => expect(reload).toHaveBeenCalled());
  });

  it('an instance admin on an unknown space is not offered the space-level "Request access"', () => {
    role.admin = true;
    renderView(<NoAccess space="secret" unknown />);
    expect(screen.getByRole('heading', { name: 'Not found or no access' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Request access' })).toBeNull();
  });

  it('"Give myself access" on a page that does not exist ends on a plain "not found": no reload, no retry button', async () => {
    role.admin = true;
    const grant = vi.spyOn(api, 'selfGrantPageAccess').mockRejectedValue(new ApiError(404, 'page not found'));
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    renderView(<NoAccess space="docs" page pageId="p1" unknown />);
    fireEvent.click(screen.getByRole('button', { name: 'Give myself access' }));
    await waitFor(() => expect(screen.getByText(/this page was not found/)).toBeTruthy());
    expect(grant).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Give myself access' })).toBeNull();
  });

  it('falls back to a plain line, without a button, when there is no space to ask about', () => {
    renderView(<NoAccess page />);
    expect(screen.getByText("You don't have access to this page.")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Request access' })).toBeNull();
  });
});

describe('NotFound', () => {
  it('is a plain 404: no rights hint, no request button', () => {
    renderView(<NotFound message="This page wasn't found — it may have been deleted or moved." />);
    expect(screen.getByText('404')).toBeTruthy();
    expect(screen.getByText(/wasn't found/)).toBeTruthy();
    expect(screen.queryByText(/access/i)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('link', { name: 'Go home' })).toBeTruthy();
  });
});
