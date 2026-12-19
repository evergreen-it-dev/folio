// @vitest-environment jsdom
/**
 * Edits the server has not confirmed while this browser keeps no copy of them: the user is told, and an in-app link
 * that would leave the editor asks first. Cancelling keeps the user where they are.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';

const state = vi.hoisted(() => ({ unprotected: true, toasts: [] as string[] }));

vi.mock('../collabOffline', () => ({ useUnprotectedEdits: () => state.unprotected }));
vi.mock('../auth/AuthProvider', () => ({ useAuthOptional: () => ({ user: { id: 'A' } }) }));
vi.mock('../ui/Toast', () => ({ useToast: () => (message: string) => void state.toasts.push(message) }));
vi.mock('./syncEngine', () => ({ setSyncOwner: () => undefined, startSyncEngine: () => () => undefined, useSyncStatus: () => ({ running: false, lastSynced: 0, lastSyncedAt: null }) }));
vi.mock('./connectivity', () => ({ startConnectivity: () => () => undefined, useConnectivity: () => 'online' }));
vi.mock('./readerReady', () => ({ maintainOfflineReader: async () => undefined }));
vi.mock('./warmUp', () => ({ warmUpBoardEditor: async () => true }));

const { OfflineRuntime } = await import('./OfflineRuntime');
import '../i18n/register';

beforeAll(async () => {
  await i18next.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  state.toasts.length = 0;
  state.unprotected = true;
  vi.restoreAllMocks();
});

function mount() {
  const link = document.createElement('a');
  link.href = '/s/eng/p/other';
  link.textContent = 'other page';
  document.body.appendChild(link);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OfflineRuntime />
    </QueryClientProvider>,
  );
  return link;
}

describe('unprotected edits', () => {
  it('warns, and an in-app link asks first; cancelling stays on the page, confirming leaves', () => {
    const link = mount();
    expect(state.toasts.some((m) => /not being saved on this device/.test(m))).toBe(true);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const stayed = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(stayed);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(stayed.defaultPrevented).toBe(true);
    confirm.mockReturnValue(true);
    const left = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(left);
    expect(left.defaultPrevented).toBe(false);
  });

  it('does nothing when the edits are safe', () => {
    state.unprotected = false;
    const link = mount();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(event);
    expect(confirm).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    expect(state.toasts).toEqual([]);
  });
});
