// @vitest-environment jsdom
/**
 * Pages paused after a 404/410 must stay in view: the indicator and its panel show them with Retry and Discard,
 * "Sync now" is reachable, and the local edits are dropped only after an explicit, confirmed Discard.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { ConnectivityIndicator } from './ConnectivityIndicator';
import { registerOpenSession, resetOpenSessionsForTests } from '../offline/openSessions';
import '../i18n/register';

const engine = vi.hoisted(() => ({
  paused: [] as { pageId: string; kind: 'doc'; space: string; since: string }[],
  pending: 0,
  retryPausedDoc: vi.fn(async (_id: string) => undefined),
  discardPausedDoc: vi.fn(async (_id: string, _since: string) => true),
  requestManualSync: vi.fn(async () => undefined),
}));

vi.mock('../offline/syncEngine', () => ({
  usePausedDocs: () => engine.paused,
  usePendingCount: () => engine.pending,
  useSyncStatus: () => ({ running: false, lastSynced: 0, lastSyncedAt: null }),
  retryLocalPage: vi.fn(),
  retryPausedDoc: (id: string) => engine.retryPausedDoc(id),
  discardPausedDoc: (id: string, since: string) => engine.discardPausedDoc(id, since),
  requestManualSync: () => engine.requestManualSync(),
}));

beforeAll(async () => {
  await i18next.changeLanguage('en');
});

beforeEach(() => {
  engine.paused = [];
  engine.pending = 0;
  engine.retryPausedDoc.mockClear();
  engine.discardPausedDoc.mockClear();
  engine.requestManualSync.mockClear();
});

afterEach(() => {
  cleanup();
  resetOpenSessionsForTests();
});

function tree(queryClient: QueryClient) {
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ConnectivityIndicator />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function renderIndicator(titleInCache?: string) {
  const queryClient = new QueryClient();
  if (titleInCache) queryClient.setQueryData(['page', 'p1'], { id: 'p1', title: titleInCache });
  const result = render(tree(queryClient));
  return { ...result, again: () => result.rerender(tree(queryClient)) };
}

describe('ConnectivityIndicator with paused pages', () => {
  it('renders nothing when nothing is pending or paused', () => {
    const { container } = renderIndicator();
    expect(container.innerHTML).toBe('');
  });

  it('stays visible with only paused pages and says they could not be synced; Sync now is reachable', () => {
    engine.paused = [{ pageId: 'p1', kind: 'doc', space: 'eng', since: '2026-12-01T00:00:00Z' }];
    renderIndicator('Release notes');
    const button = screen.getByRole('button', { name: /Sync paused: 1/ });
    expect(button.getAttribute('data-connectivity')).toBe('paused');
    fireEvent.click(button);
    expect(screen.queryByText('Everything is synced.')).toBeNull();
    expect(screen.getByText(/couldn't be synced \(no access, read-only, or deleted\): 1/)).toBeTruthy();
    expect(screen.getByText('Release notes').getAttribute('href')).toBe('/s/eng/p/p1');
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    expect(engine.requestManualSync).toHaveBeenCalledTimes(1);
  });

  it('Retry retries that one page', () => {
    engine.paused = [{ pageId: 'p1', kind: 'doc', space: 'eng', since: '2026-12-01T00:00:00Z' }];
    renderIndicator('Release notes');
    fireEvent.click(screen.getByRole('button', { name: /Sync paused/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(engine.retryPausedDoc).toHaveBeenCalledWith('p1');
    expect(engine.discardPausedDoc).not.toHaveBeenCalled();
  });

  it('Discard drops the edits only after the confirmation, never on the first click', () => {
    engine.paused = [{ pageId: 'p1', kind: 'doc', space: 'eng', since: '2026-12-01T00:00:00Z' }];
    renderIndicator('Release notes');
    fireEvent.click(screen.getByRole('button', { name: /Sync paused/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(engine.discardPausedDoc).not.toHaveBeenCalled();
    expect(screen.getByText(/“Release notes” will be deleted from this device/)).toBeTruthy();
    // Cancel keeps everything.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(engine.discardPausedDoc).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Discard' }).at(-1)!);
    expect(engine.discardPausedDoc).toHaveBeenCalledWith('p1', '2026-12-01T00:00:00Z');
  });

  it('a Discard dialog opened for one entry does not come back for a newer entry of the same page', () => {
    engine.paused = [{ pageId: 'p1', kind: 'doc', space: 'eng', since: '2026-12-01T00:00:00Z' }];
    const view = renderIndicator('Release notes');
    fireEvent.click(screen.getByRole('button', { name: /Sync paused/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.getByText(/will be deleted from this device/)).toBeTruthy();

    // The pause is lifted (the queue cleared)...
    engine.paused = [];
    view.again();
    expect(screen.queryByText(/will be deleted from this device/)).toBeNull();
    // ...and a new paused entry for the same page appears: the old confirmation must not be resurrected.
    engine.paused = [{ pageId: 'p1', kind: 'doc', space: 'eng', since: '2026-12-02T00:00:00Z' }];
    view.again();
    expect(screen.queryByText(/will be deleted from this device/)).toBeNull();
    expect(engine.discardPausedDoc).not.toHaveBeenCalled();
  });

  it('a paused page that is open in the editor offers Retry but not Discard', () => {
    engine.paused = [{ pageId: 'p1', kind: 'doc', space: 'eng', since: '2026-12-01T00:00:00Z' }];
    registerOpenSession('p1');
    renderIndicator('Release notes');
    fireEvent.click(screen.getByRole('button', { name: /Sync paused/ }));
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
  });
});
