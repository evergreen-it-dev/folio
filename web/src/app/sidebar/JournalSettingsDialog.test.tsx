// @vitest-environment jsdom
/**
 * "Journal…" dialog: off by default, folder and template choice, the folder is checked before the request,
 * and only a change is sent.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { JournalSettingsDialog } from './JournalSettingsDialog';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

beforeAll(async () => {
  await i18next.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: () => Promise.resolve(body) }) as Response;

function setup(journal?: { folder: string; template?: string }) {
  const patches: unknown[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/spaces') return json({ spaces: [{ slug: 'demo', name: 'Demo', pageCount: 1, ...(journal ? { journal } : {}) }] });
    if (url === '/api/spaces/demo/templates') return json({ templates: [{ id: 'tpl-1', title: 'Daily note', kind: 'doc', path: '_templates/daily-note.md' }] });
    if (url === '/api/spaces/demo/journal-settings' && init?.method === 'PATCH') {
      patches.push(JSON.parse(String(init.body)));
      return json({ slug: 'demo', journal: null });
    }
    return json({ error: 'not found' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <JournalSettingsDialog space="demo" onClose={onClose} />
    </QueryClientProvider>,
  );
  return { patches, onClose };
}

describe('JournalSettingsDialog', () => {
  it('starts off with the default folder; turning it on sends the folder and the template', async () => {
    const { patches, onClose } = setup();
    const toggle = (await screen.findByRole('switch')) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect((screen.getByLabelText('Folder') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(toggle);
    expect((screen.getByLabelText('Folder') as HTMLInputElement).value).toBe('journal');
    fireEvent.change(screen.getByLabelText('Folder'), { target: { value: 'notes/daily' } });
    await screen.findByRole('option', { name: 'Daily note' });
    fireEvent.change(screen.getByLabelText('Template'), { target: { value: 'tpl-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(patches).toEqual([{ folder: 'notes/daily', template: 'tpl-1' }]));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('refuses a bad folder before sending anything', async () => {
    const { patches } = setup();
    fireEvent.click(await screen.findByRole('switch'));
    for (const bad of ['/abs', '../up', '.agent', 'a/.hidden', 'media/assets', '']) {
      fireEvent.change(screen.getByLabelText('Folder'), { target: { value: bad } });
      expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
      expect(screen.getByLabelText('Folder').getAttribute('aria-invalid')).toBe('true');
    }
    expect(patches).toEqual([]);
  });

  it('turning an enabled journal off sends folder null', async () => {
    const { patches } = setup({ folder: 'journal' });
    const toggle = (await screen.findByRole('switch')) as HTMLInputElement;
    await waitFor(() => expect(toggle.checked).toBe(true));
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(patches).toEqual([{ folder: null }]));
  });
});

describe('journal strings exist in every language', () => {
  const read = (lang: string) => JSON.parse(readFileSync(resolve(__dirname, `../i18n/${lang}.json`), 'utf8')) as { journal: Record<string, unknown>; sidebar: { spaceMenu: { journal: string } } };
  const keys = (o: Record<string, unknown>, prefix = ''): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' && v !== null ? keys(v as Record<string, unknown>, `${prefix}${k}.`) : [`${prefix}${k}`]));
  it.each(['uk', 'es', 'fr', 'ja', 'ko', 'pt', 'de'])('%s has the same journal keys as English, none empty', (lang) => {
    const en = read('en');
    const other = read(lang);
    expect(keys(other.journal).sort()).toEqual(keys(en.journal).sort());
    expect(other.sidebar.spaceMenu.journal).toBeTruthy();
    for (const k of keys(other.journal)) {
      const value = k.split('.').reduce<unknown>((acc, part) => (acc as Record<string, unknown>)[part], other.journal);
      expect(String(value).trim().length, k).toBeGreaterThan(0);
    }
    // The placeholders of the template hint stay as variables in every language.
    const hint = (other.journal.settings as Record<string, string>).templateHint;
    for (const v of ['{{date}}', '{{author}}', '{{title}}']) expect(hint).toContain(v);
    // The row menu's confirmation names the folder in every language.
    expect((other.journal.menu as Record<string, string>).turnOffBody).toContain('{{folder}}');
  });
});
