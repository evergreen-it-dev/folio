// @vitest-environment jsdom
/**
 * A page that did not open:
 *  - 404 without a role in the route's space -> "not found or no access": the
 *    server answers a private space the same way as a missing page, so the
 *    space request is offered (and an instance admin's self-grant);
 *  - 404 with a role -> PageGone (covered in PageContent.gone.test.tsx);
 *  - 403 -> NoAccess: the request-access button appears only when the caller
 *    has no role in the route's space.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import i18next from 'i18next';
import type { SpaceRole } from '@shared/contracts';
import { ApiError, api } from '../api';
import { PageView } from './PageView';
import '../i18n/register';

// Only the error screens are under test; the editors are heavy and irrelevant.
vi.mock('../../editor', () => ({ PageEditor: () => null }));
vi.mock('../../diagrams', () => ({ BoardEditor: () => null }));
vi.mock('../Shell', () => ({ useSetHeaderInfo: () => undefined }));

const role = vi.hoisted(() => ({ current: undefined as SpaceRole | undefined, admin: false }));
vi.mock('../auth/AuthProvider', () => ({
  useSpaceRole: () => role.current,
  useAuthOptional: () => ({ user: { isAdmin: role.admin } }),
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
});

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/s/secret/p/page-1']}>
        <Routes>
          <Route path="/s/:space/p/:id" element={<PageView />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('PageContent, a page that did not open', () => {
  it('404 without a role in the space -> "not found or no access" with the SPACE request', async () => {
    vi.spyOn(api, 'getPage').mockRejectedValue(new ApiError(404, 'page not found'));
    vi.spyOn(api, 'getMovedPage').mockRejectedValue(new ApiError(404, 'page not found'));
    const create = vi.spyOn(api, 'createAccessRequest').mockResolvedValue({ ok: true });
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Not found or no access' })).toBeTruthy());
    expect(screen.getByText("This page doesn't exist, or you don't have access to it.")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Give myself access' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Request access' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith('secret'));
  });

  it('404 for an instance admin without a role -> the self-grant for the page only; the space-level request is hidden for instance admins', async () => {
    role.admin = true;
    vi.spyOn(api, 'getPage').mockRejectedValue(new ApiError(404, 'page not found'));
    vi.spyOn(api, 'getMovedPage').mockRejectedValue(new ApiError(404, 'page not found'));
    renderPage();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Give myself access' })).toBeTruthy());
    expect(screen.getByRole('heading', { name: 'Not found or no access' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Request access' })).toBeNull();
  });

  it('403 without a role in the space -> "no access" with the request button, not a 404', async () => {
    vi.spyOn(api, 'getPage').mockRejectedValue(new ApiError(403, 'requires viewer+ role on this page'));
    renderPage();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'No access' })).toBeTruthy());
    expect(screen.queryByText('404')).toBeNull();
    expect(screen.getByText(/You don't have access to the space “secret”/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Request access' })).toBeTruthy();
  });

  it('403 for a member of the space -> the page is restricted; the request is for the PAGE (its id is passed down)', async () => {
    role.current = 'editor';
    vi.spyOn(api, 'getPage').mockRejectedValue(new ApiError(403, 'requires viewer+ role on this page'));
    const create = vi.spyOn(api, 'createAccessRequest').mockResolvedValue({ ok: true });
    renderPage();
    await waitFor(() => expect(screen.getByText(/open only to specific people/)).toBeTruthy());
    expect(screen.queryByText('404')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Request access' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith('secret', 'page-1'));
  });
});
