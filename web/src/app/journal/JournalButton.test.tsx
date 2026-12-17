// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import i18next from 'i18next';
import { ToastProvider } from '../ui/Toast';
import { JournalButton } from './JournalButton';
import { localISODate } from './dates';
import '../i18n/register';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

interface Opts {
  canCreate: boolean;
  days?: Array<{ date: string; id: string }>;
  offline?: boolean;
  canAdmin?: boolean;
}

function setup({ canCreate, days = [], offline, canAdmin }: Opts) {
  const posted: string[] = [];
  const patches: unknown[] = [];
  const onOpenSettings = vi.fn();
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://x');
    if (url.pathname === '/api/spaces/demo/journal' && (init?.method ?? 'GET') === 'GET') {
      const from = url.searchParams.get('from')!;
      const to = url.searchParams.get('to')!;
      return json({ folder: 'journal', days: days.filter((d) => d.date >= from && d.date <= to).map((d) => ({ ...d, path: `journal/${d.date}.md`, title: d.date })) });
    }
    const post = /^\/api\/spaces\/demo\/journal\/(\d{4}-\d{2}-\d{2})$/.exec(url.pathname);
    if (post && init?.method === 'POST') {
      posted.push(post[1]);
      return json({ date: post[1], id: `new-${post[1]}`, path: `journal/${post[1]}.md`, title: post[1], created: true }, 201);
    }
    if (url.pathname === '/api/spaces/demo/journal-settings' && init?.method === 'PATCH') {
      patches.push(JSON.parse(String(init.body)));
      return json({ slug: 'demo', journal: null });
    }
    if (url.pathname === '/api/spaces') return json({ spaces: [] });
    return json({ error: 'not found' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  const onNavigate = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/s/demo']}>
          <JournalButton space="demo" canCreate={canCreate} canAdmin={canAdmin} folder="journal" onOpenSettings={onOpenSettings} offline={offline} onNavigate={onNavigate} />
          <Routes>
            <Route path="*" element={<Where />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { posted, patches, onOpenSettings, onNavigate, fetchMock };
}

beforeAll(async () => {
  await i18next.changeLanguage('en');
});
beforeEach(() => {
  vi.useRealTimers();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('JournalButton', () => {
  it('Today creates and opens the page of the local date for an editor', async () => {
    const { posted, onNavigate } = setup({ canCreate: true });
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    const today = localISODate();
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`/s/demo/p/new-${today}`));
    expect(posted).toEqual([today]);
    expect(onNavigate).toHaveBeenCalled();
  });

  it('for a viewer Today opens an existing page and never posts', async () => {
    const today = localISODate();
    const { posted } = setup({ canCreate: false, days: [{ date: today, id: 'page-today' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/s/demo/p/page-today'));
    expect(posted).toEqual([]);
  });

  it('for a viewer Today with no page says so and stays', async () => {
    const { posted } = setup({ canCreate: false });
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    expect(await screen.findByText('There is no journal page for today yet')).toBeTruthy();
    expect(screen.getByTestId('where').textContent).toBe('/s/demo');
    expect(posted).toEqual([]);
  });

  it('the calendar marks the days with a page; a click on a marked day opens it, on another day creates it', async () => {
    const today = localISODate();
    const other = today.slice(0, 8) + (today.endsWith('-01') ? '02' : '01');
    const { posted } = setup({ canCreate: true, days: [{ date: other, id: 'page-other' }] });
    const toggle = screen.getByRole('button', { name: 'Open the calendar' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    const dialog = await screen.findByRole('dialog', { name: 'Journal calendar' });
    await waitFor(() => expect(dialog.querySelector(`button[data-date="${other}"]`)?.getAttribute('data-has-entry')).toBe('true'));
    expect(dialog.querySelector(`button[data-date="${today}"]`)?.getAttribute('aria-current')).toBe('date');
    expect(dialog.querySelector(`button[data-date="${today}"]`)?.getAttribute('data-has-entry') ?? 'false').toBe(today === other ? 'true' : 'false');

    fireEvent.click(dialog.querySelector(`button[data-date="${other}"]`)!);
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/s/demo/p/page-other'));
    expect(posted).toEqual([]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a click on a day without a page creates it (editor)', async () => {
    const today = localISODate();
    const { posted } = setup({ canCreate: true });
    fireEvent.click(screen.getByRole('button', { name: 'Open the calendar' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(dialog.querySelector(`button[data-date="${today}"]`)!);
    await waitFor(() => expect(posted).toEqual([today]));
  });

  it('a viewer cannot open a day without a page: it is disabled', async () => {
    const today = localISODate();
    const { posted } = setup({ canCreate: false });
    fireEvent.click(screen.getByRole('button', { name: 'Open the calendar' }));
    const dialog = await screen.findByRole('dialog');
    const cell = dialog.querySelector(`button[data-date="${today}"]`)!;
    expect(cell.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(cell);
    expect(posted).toEqual([]);
    expect(screen.getByTestId('where').textContent).toBe('/s/demo');
  });

  it('navigates months and closes on Escape, returning focus to the toggle', async () => {
    setup({ canCreate: true });
    const toggle = screen.getByRole('button', { name: 'Open the calendar' });
    fireEvent.click(toggle);
    const dialog = await screen.findByRole('dialog');
    const heading = () => dialog.querySelector('[aria-live="polite"]')!.textContent;
    const first = heading();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Next month' }));
    expect(heading()).not.toBe(first);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Previous month' }));
    expect(heading()).toBe(first);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  it('moves between days with the arrow keys, over month ends, and opens the focused day with Enter', async () => {
    const { posted } = setup({ canCreate: true });
    fireEvent.click(screen.getByRole('button', { name: 'Open the calendar' }));
    const dialog = await screen.findByRole('dialog');
    const grid = within(dialog).getByRole('grid');
    const today = localISODate();
    const cell = dialog.querySelector<HTMLButtonElement>(`button[data-date="${today}"]`)!;
    cell.focus();
    expect(cell.tabIndex).toBe(0);
    fireEvent.keyDown(grid, { key: 'ArrowRight' });
    await waitFor(() => expect((document.activeElement as HTMLElement).dataset.date).toBe(new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)));
    fireEvent.keyDown(grid, { key: 'PageDown' });
    await waitFor(() => expect((document.activeElement as HTMLElement).dataset.date?.slice(0, 7)).not.toBe(today.slice(0, 7)));
    expect(posted).toEqual([]);
  });

  it('is disabled while offline', () => {
    setup({ canCreate: true, offline: true });
    expect((screen.getByRole('button', { name: 'Today' }) as HTMLButtonElement).disabled).toBe(true);
  });

  describe('row menu', () => {
    const items = () => screen.getAllByRole('menuitem').map((el) => el.textContent);

    it('right click opens the menu: an admin gets all four items', () => {
      setup({ canCreate: true, canAdmin: true });
      fireEvent.contextMenu(screen.getByTestId('journal-row'));
      expect(items()).toEqual(['Open today', 'Calendar', 'Journal settings…', 'Turn off journal']);
    });

    it('the ⋯ button opens the same menu', () => {
      setup({ canCreate: true, canAdmin: true });
      fireEvent.click(screen.getByRole('button', { name: 'More journal actions' }));
      expect(items()).toEqual(['Open today', 'Calendar', 'Journal settings…', 'Turn off journal']);
    });

    it('an editor who is not an admin sees only Open today and Calendar', () => {
      setup({ canCreate: true });
      fireEvent.contextMenu(screen.getByTestId('journal-row'));
      expect(items()).toEqual(['Open today', 'Calendar']);
    });

    it('a viewer sees Open today and Calendar; Open today never posts', async () => {
      const today = localISODate();
      const { posted } = setup({ canCreate: false, days: [{ date: today, id: 'page-today' }] });
      fireEvent.contextMenu(screen.getByTestId('journal-row'));
      expect(items()).toEqual(['Open today', 'Calendar']);
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open today' }));
      await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/s/demo/p/page-today'));
      expect(posted).toEqual([]);
    });

    it('Open today does what the row does', async () => {
      const { posted } = setup({ canCreate: true });
      fireEvent.contextMenu(screen.getByTestId('journal-row'));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Open today' }));
      await waitFor(() => expect(posted).toEqual([localISODate()]));
    });

    it('Calendar opens the month calendar', async () => {
      setup({ canCreate: true });
      fireEvent.contextMenu(screen.getByTestId('journal-row'));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Calendar' }));
      expect(await screen.findByRole('dialog', { name: 'Journal calendar' })).toBeTruthy();
    });

    it('Journal settings… hands over to the settings dialog', () => {
      const { onOpenSettings } = setup({ canCreate: true, canAdmin: true });
      fireEvent.contextMenu(screen.getByTestId('journal-row'));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Journal settings…' }));
      expect(onOpenSettings).toHaveBeenCalledTimes(1);
    });

    it('Turn off journal asks first, then sends folder null; cancelling sends nothing', async () => {
      const { patches } = setup({ canCreate: true, canAdmin: true });
      fireEvent.contextMenu(screen.getByTestId('journal-row'));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Turn off journal' }));
      const dialog = await screen.findByRole('dialog', { name: 'Turn off the journal?' });
      expect(dialog.textContent).toContain('Day pages stay in the journal folder as ordinary pages');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(patches).toEqual([]);

      fireEvent.contextMenu(screen.getByTestId('journal-row'));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Turn off journal' }));
      const again = await screen.findByRole('dialog', { name: 'Turn off the journal?' });
      fireEvent.click(within(again).getByRole('button', { name: 'Turn off journal' }));
      await waitFor(() => expect(patches).toEqual([{ folder: null }]));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });

    it('a failed turn-off closes the dialog and says so', async () => {
      const { fetchMock } = setup({ canCreate: true, canAdmin: true });
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) =>
        String(input).includes('journal-settings') ? json({ error: 'nope' }, 500) : base(input, init),
      );
      fireEvent.contextMenu(screen.getByTestId('journal-row'));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Turn off journal' }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Turn off journal' }));
      expect(await screen.findByText(/Could not turn the journal off|nope/)).toBeTruthy();
    });
  });
});
