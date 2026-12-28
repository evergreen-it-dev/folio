// @vitest-environment jsdom
/**
 * A page just created with «+» or from a template opens in the mode the space asks for, with the title selected
 * (router state); a link, a bookmark or a reload (no state) opens in Reading.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import i18next from 'i18next';
import type { PageDoc } from '@shared/contracts';
import { api } from '../api';
import { PageView } from './PageView';
import '../i18n/register';

vi.mock('../../editor', () => ({
  PageEditor: (props: { defaultMode?: string; selectTitle?: boolean; readOnly?: boolean }) => (
    <div data-testid="editor">{`${props.defaultMode}|${props.selectTitle === true ? 'select' : 'plain'}|${props.readOnly ? 'ro' : 'rw'}`}</div>
  ),
}));
vi.mock('../../diagrams', () => ({ BoardEditor: () => null }));
vi.mock('../Shell', () => ({ useSetHeaderInfo: () => undefined }));
vi.mock('../auth/AuthProvider', () => ({ useSpaceRole: () => 'editor', useAuthOptional: () => null }));

beforeAll(async () => {
  await i18next.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function State() {
  return <div data-testid="state">{JSON.stringify(useLocation().state)}</div>;
}

function renderAt(state: unknown) {
  vi.spyOn(api, 'getPage').mockResolvedValue({ id: 'P1', space: 'demo', path: 'a.md', kind: 'doc', title: 'New page', markdown: '# New page\n', updatedAt: '2026-01-01T00:00:00Z' } as unknown as PageDoc);
  vi.spyOn(api, 'getMyPageRole').mockResolvedValue({ role: 'editor' });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[{ pathname: '/s/demo/p/P1', state }]}>
        <State />
        <Routes>
          <Route path="/s/:space/p/:id" element={<PageView />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('how a page opens', () => {
  it('no router state (a link, a bookmark, a reload): Reading, nothing selected', async () => {
    renderAt(null);
    await waitFor(() => expect(screen.getByTestId('editor')).toBeTruthy());
    expect(screen.getByTestId('editor').textContent).toBe('reading|plain|rw');
  });

  it('Source with the title selected, taken once: the request is wiped from the history entry but the page keeps its mode', async () => {
    renderAt({ startEditing: true, mode: 'source', selectTitle: true });
    await waitFor(() => expect(screen.getByTestId('editor').textContent).toBe('source|select|rw'));
    await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('null'));
    expect(screen.getByTestId('editor').textContent).toBe('source|select|rw');
  });

  it('Live edit with the title selected', async () => {
    renderAt({ startEditing: true, mode: 'live', selectTitle: true });
    await waitFor(() => expect(screen.getByTestId('editor').textContent).toBe('live|select|rw'));
  });

  it('the welcome wizard (startEditing only): Live edit, no title selection', async () => {
    renderAt({ startEditing: true });
    await waitFor(() => expect(screen.getByTestId('editor').textContent).toBe('live|plain|rw'));
  });

  it('state written by hand asking to select without a mode is ignored', async () => {
    renderAt({ selectTitle: true });
    await waitFor(() => expect(screen.getByTestId('editor').textContent).toBe('reading|plain|rw'));
  });
});
