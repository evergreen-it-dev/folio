// @vitest-environment jsdom
/**
 * The tree endpoint answers 404 for a missing space and for a private one alike: a caller without a role gets
 * "not found or no access" with the space request, a member gets the plain 404.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import i18next from 'i18next';
import { ApiError, api } from '../api';
import { FolderView } from './FolderView';
import '../i18n/register';

vi.mock('../Shell', () => ({ useSetHeaderInfo: () => undefined }));
const auth = vi.hoisted(() => ({ role: undefined as string | undefined }));
vi.mock('../auth/AuthProvider', () => ({
  useSpaceRole: () => auth.role,
  useAuthOptional: () => ({ user: { isAdmin: false } }),
}));

beforeAll(async () => {
  await i18next.changeLanguage('en');
});

afterEach(() => {
  auth.role = undefined;
  cleanup();
  vi.restoreAllMocks();
});

function renderFolder() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/s/acme/d/guides']}>
        <Routes>
          <Route path="/s/:space/d/*" element={<FolderView />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('FolderView, a tree that answers 404', () => {
  it('without a role: "not found or no access" with the space request', async () => {
    vi.spyOn(api, 'getTree').mockRejectedValue(new ApiError(404, 'space not found'));
    renderFolder();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Not found or no access' })).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Request access' })).toBeTruthy();
  });

  it('with a role: the plain 404, no request', async () => {
    auth.role = 'viewer';
    vi.spyOn(api, 'getTree').mockRejectedValue(new ApiError(404, 'space not found'));
    renderFolder();
    await waitFor(() => expect(screen.getByText(/Space "acme" not found/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Request access' })).toBeNull();
  });
});
