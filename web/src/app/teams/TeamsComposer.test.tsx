// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { TeamsComposer } from './TeamsComposer';

const mocks = vi.hoisted(() => ({ listSpaces: vi.fn(), createPage: vi.fn(), submit: vi.fn() }));
vi.mock('@microsoft/teams-js', () => ({ dialog: { url: { submit: mocks.submit } } }));
vi.mock('../api', () => ({ api: { listSpaces: mocks.listSpaces, createPage: mocks.createPage } }));
vi.mock('../auth/AuthProvider', () => ({ AuthProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock('../errorText', () => ({ useApiErrorText: () => (_: unknown, key: string) => key }));
vi.mock('../routes/PageContent', () => ({ PageContent: ({ id, startInEditMode }: { id: string; startInEditMode: boolean }) => <div>{startInEditMode ? 'editing ' : ''}{id}</div> }));
vi.mock('./TeamsGate', () => ({ TeamsGate: ({ children }: { children: ReactNode }) => children }));
vi.mock('react-i18next', async (original) => ({ ...(await original<typeof import('react-i18next')>()), useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => { cleanup(); vi.resetAllMocks(); });

function openComposer(kind: 'doc' | 'board') {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[`/teams/compose?kind=${kind}&app=88888888-8888-4888-8888-888888888888`]}>
        <TeamsComposer />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it('creates in a writable space, opens edit mode, and returns only the page ID to the Teams composer', async () => {
  mocks.listSpaces.mockResolvedValue({ spaces: [{ slug: 'docs', name: 'Docs', myRole: 'viewer' }, { slug: 'eng', name: 'Engineering', myRole: 'editor' }] });
  mocks.createPage.mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce({ id: 'board-1', title: 'Plan', space: 'eng', kind: 'board' });
  openComposer('board');
  fireEvent.change(await screen.findByLabelText('teams.pageTitle'), { target: { value: ' Plan ' } });
  expect(screen.queryByRole('option', { name: 'Docs' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'teams.create' }));
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: 'teams.create' }));
  await screen.findByText('editing board-1');
  expect(mocks.createPage.mock.calls[0][0]).toMatchObject({ space: 'eng', parentPath: '', title: 'Plan', kind: 'board' });
  expect(mocks.createPage.mock.calls[1][0]).toEqual(mocks.createPage.mock.calls[0][0]);
  fireEvent.click(screen.getByRole('button', { name: 'teams.insertInMessage' }));
  expect(mocks.submit).toHaveBeenCalledWith({ pageId: 'board-1' }, ['88888888-8888-4888-8888-888888888888']);
});

it('does not offer creation when the user can only read', async () => {
  mocks.listSpaces.mockResolvedValue({ spaces: [{ slug: 'eng', name: 'Engineering', myRole: 'viewer' }] });
  openComposer('doc');
  await screen.findByText('teams.noWritableSpaces');
  expect(screen.queryByRole('button', { name: 'teams.create' })).toBeNull();
  expect(mocks.createPage).not.toHaveBeenCalled();
});
