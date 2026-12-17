// @vitest-environment jsdom
/**
 * "Replace access token": the dialog sends the trimmed token to PUT /api/spaces/:space/git/token, closes on 204,
 * and stays open with a localized message when the server refuses the token (server/spaceGitToken.test.ts covers
 * the server side).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { GitTokenDialog } from './GitTokenDialog';

beforeAll(async () => {
  await i18next.changeLanguage('en');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubPut(status: number, body?: unknown) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    ({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) }) as Response,
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderDialog(onClose = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <GitTokenDialog space="acme-wiki" onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

const tokenInput = () => screen.getByLabelText('Access token (PAT)') as HTMLInputElement;
const replaceButton = () => screen.getByRole('button', { name: 'Replace' }) as HTMLButtonElement;

describe('GitTokenDialog', () => {
  it('sends the trimmed token and closes once the server accepts it', async () => {
    const fetchMock = stubPut(204);
    const onClose = renderDialog();
    expect(replaceButton().disabled).toBe(true);

    fireEvent.change(tokenInput(), { target: { value: '  tok-new\n' } });
    fireEvent.click(replaceButton());

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('/api/spaces/acme-wiki/git/token');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({ token: 'tok-new' });
  });

  it('stays open with a localized message when the server refuses the token', async () => {
    stubPut(400, { error: 'could not push to the repository with this token: refused or unreachable' });
    const onClose = renderDialog();

    fireEvent.change(tokenInput(), { target: { value: 'tok-wrong' } });
    fireEvent.click(replaceButton());

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(i18next.t('app:errors.gitTokenRejected'));
    expect(onClose).not.toHaveBeenCalled();
  });
});
