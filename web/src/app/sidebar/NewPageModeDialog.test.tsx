// @vitest-environment jsdom
/**
 * "Default mode for new pages" dialog: the first option names the instance default, the current override is
 * selected, Save is disabled until the choice changes, and it PATCHes the chosen mode (null = instance default).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { NewPageModeDialog } from './NewPageModeDialog';

beforeAll(async () => {
  await i18next.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) } as Response;
}

function stubApi(override: string | null, instance: string) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === '/api/spaces') return jsonResponse({ spaces: [{ slug: 'docs', name: 'Docs', pageCount: 1, newPageModeOverride: override, newPageMode: override ?? instance }] });
    if (url === '/api/config') return jsonResponse({ defaultRepoUrl: null, githubOAuth: false, newPageMode: instance });
    if (url === '/api/spaces/docs/new-page-mode') return jsonResponse({ slug: 'docs' });
    return jsonResponse({ error: 'not found' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderDialog(onClose = vi.fn()) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <NewPageModeDialog space="docs" onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

const radio = (name: string | RegExp) => screen.getByRole('radio', { name }) as HTMLInputElement;
const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;

describe('NewPageModeDialog', () => {
  it('offers the instance default (with its value), Reading, Live edit and Source', async () => {
    stubApi(null, 'source');
    renderDialog();
    await waitFor(() => expect(radio('Instance default (Source)')).toBeTruthy());
    expect(radio('Reading')).toBeTruthy();
    expect(radio('Live edit')).toBeTruthy();
    expect(radio('Source')).toBeTruthy();
    expect(radio(/Instance default/).checked).toBe(true);
    expect(save().disabled).toBe(true);
  });

  it('selects the space override and PATCHes a changed choice', async () => {
    const fetchMock = stubApi('live', 'reading');
    const onClose = renderDialog();
    await waitFor(() => expect(radio('Live edit').checked).toBe(true));
    fireEvent.click(radio('Source'));
    expect(save().disabled).toBe(false);
    fireEvent.click(save());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const patch = fetchMock.mock.calls.find(([url]) => String(url) === '/api/spaces/docs/new-page-mode');
    expect(patch?.[1]?.method).toBe('PATCH');
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ newPageMode: 'source' });
  });

  it('going back to the instance default sends null', async () => {
    const fetchMock = stubApi('reading', 'live');
    renderDialog();
    await waitFor(() => expect(radio('Reading').checked).toBe(true));
    fireEvent.click(radio(/Instance default/));
    fireEvent.click(save());
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/spaces/docs/new-page-mode')).toBe(true));
    const patch = fetchMock.mock.calls.find(([url]) => String(url) === '/api/spaces/docs/new-page-mode');
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ newPageMode: null });
  });
});
