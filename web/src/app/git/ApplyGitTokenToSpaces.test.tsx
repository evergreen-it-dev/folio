// @vitest-environment jsdom
/** Changing a saved token in "Git access" and giving it to the spaces connected to its host (server side: server/spaceGitToken.test.ts). */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import type { GitCredentialInfo, SpaceInfo } from '@shared/contracts';
import { ToastProvider } from '../ui/Toast';
import { GitCredentialsSettings } from './GitCredentialsSettings';

beforeAll(async () => {
  await i18next.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const credential: GitCredentialInfo = { id: 'cred-1', host: 'git.acme.example', provider: 'gitlab', label: 'git.acme.example', createdAt: '2026-12-29T00:00:00.000Z', source: 'pat' };
const space = (slug: string, repoUrl: string | null, myRole: SpaceInfo['myRole'] = 'admin') =>
  ({ slug, name: `Space ${slug}`, pageCount: 1, myRole, git: { repoUrl, branch: 'main' } }) as unknown as SpaceInfo;
const spaces = [
  space('docs', 'https://git.acme.example/team/docs.git'),
  space('plans', 'https://GIT.acme.example/team/plans.git'),
  space('read-only', 'https://git.acme.example/team/other.git', 'editor'),
  space('elsewhere', 'https://git.other.example/team/docs.git'),
  space('over-ssh', 'git@git.acme.example:team/docs.git'),
  space('local', null),
];

function openDialog(list: SpaceInfo[], refused: string[] = []) {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method !== 'GET') calls.push({ method, url, body: JSON.parse(String(init?.body)) });
    const answer = (status: number, body?: unknown) => ({ ok: status < 300, status, json: () => Promise.resolve(body) }) as Response;
    if (url === '/api/spaces') return answer(200, { spaces: list });
    if (url === '/api/me/git-credentials') return method === 'POST' ? answer(201, credential) : answer(200, { credentials: [credential] });
    const token = /^\/api\/spaces\/([^/]+)\/git\/token$/.exec(url);
    if (token) return refused.includes(token[1]) ? answer(400, { error: 'could not push to the repository with this token: refused or unreachable' }) : answer(204);
    return answer(200, {});
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <GitCredentialsSettings onClose={vi.fn()} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return calls;
}

async function changeToken(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: 'Change the token of "git.acme.example"' }));
  fireEvent.change(screen.getByLabelText('Access token (PAT)'), { target: { value: ' tok-new ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
}

describe('a saved git token', () => {
  it('is changed in place and then offered to the spaces of its host that the person administers', async () => {
    const calls = openDialog(spaces, ['plans']);
    await screen.findByRole('button', { name: 'Use the "git.acme.example" token in your spaces' });
    await changeToken();

    await screen.findByText('Replace the token in your spaces?');
    expect(calls).toEqual([{ method: 'POST', url: '/api/me/git-credentials', body: { host: 'git.acme.example', provider: 'gitlab', token: 'tok-new' } }]);
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);

    calls.length = 0;
    fireEvent.click(screen.getByRole('button', { name: 'Replace in selected: 2' }));
    // One refusal does not stop the others, and only the refused space is left to try again.
    await screen.findByRole('button', { name: 'Replace in selected: 1' });
    expect(calls).toEqual(['docs', 'plans'].map((slug) => ({ method: 'PUT', url: `/api/spaces/${slug}/git/token`, body: { credentialId: 'cred-1' } })));
    const rows = screen.getAllByRole('listitem');
    expect(within(rows[0]).getByText('Replaced')).toBeTruthy();
    expect(within(rows[1]).getByRole('alert').textContent).toBe(i18next.t('app:errors.gitTokenRejected'));
  });

  it('shows a repository on plain http as it is and does not choose it', async () => {
    openDialog([spaces[0], space('in-the-clear', 'http://git.acme.example/team/plain.git')]);
    fireEvent.click(await screen.findByRole('button', { name: 'Use the "git.acme.example" token in your spaces' }));
    expect(screen.getByText('http://git.acme.example/team/plain.git')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: /in-the-clear/ }) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByRole('button', { name: 'Replace in selected: 1' })).toBeTruthy();
  });

  it('skips the spaces that are not chosen', async () => {
    const calls = openDialog(spaces);
    fireEvent.click(await screen.findByRole('button', { name: 'Use the "git.acme.example" token in your spaces' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Space docs/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Replace in selected: 1' }));
    await screen.findByText('Replaced');
    expect(calls.map((c) => c.url)).toEqual(['/api/spaces/plans/git/token']);
  });

  it('is changed without an offer when no space can take it', async () => {
    const calls = openDialog(spaces.slice(2));
    await changeToken();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull());
    expect(calls).toHaveLength(1);
    expect(screen.queryByText('Replace the token in your spaces?')).toBeNull();
    expect(screen.queryByRole('button', { name: /in your spaces/ })).toBeNull();
  });
});
