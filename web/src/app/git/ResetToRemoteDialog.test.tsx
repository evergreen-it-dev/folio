// @vitest-environment jsdom
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { ToastProvider } from '../ui/Toast';
import { ResetToRemoteDialog } from './ResetToRemoteDialog';

beforeAll(async () => {
  await i18next.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function confirmWith(git: { status: string; lastError: string | null }, changedCount: number) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ git, backupRef: null, changedCount }) }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <ResetToRemoteDialog space="s" onClose={() => undefined} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  expect(screen.getByText(/nested repositories are not in the backup/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Take the version from git' }));
}

it('a reset that failed is not reported as done', async () => {
  confirmWith({ status: 'error', lastError: 'no network' }, 0);
  expect(await screen.findByText('Could not take the version from git: no network')).toBeTruthy();
  expect(screen.queryByText(/Took the version/)).toBeNull();
});

it('says how many files changed', async () => {
  confirmWith({ status: 'clean', lastError: null }, 3);
  expect(await screen.findByText(/files changed: 3/)).toBeTruthy();
});
