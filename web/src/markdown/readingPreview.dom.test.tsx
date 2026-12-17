// @vitest-environment jsdom
/**
 * Hover cards over internal page links in the Reading view, and the new-tab
 * clicks (Cmd/Ctrl/Shift+click, macOS Ctrl+click as a context menu).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import i18next from 'i18next';
import { Markdown } from './index';
import { clearPreviewCache } from './pagePreview';

const MD = 'See [Alpha](alpha.md) and [site](https://example.com) or [mail](mailto:a@b.c).';

function Where() {
  return <div data-testid="where">{useLocation().pathname}</div>;
}

function stubFetch() {
  const fn = vi.fn(async (url: string) => {
    const u = new URL(url, 'http://localhost');
    if (u.pathname === '/api/resolve') {
      return u.searchParams.get('path') === 'alpha.md'
        ? new Response(JSON.stringify({ id: 'A', space: 'eng', title: 'Alpha page', path: 'alpha.md' }))
        : new Response('', { status: 404 });
    }
    return new Response(JSON.stringify({ markdown: '# Alpha page\n\nAlpha body text.' }));
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function setup(extra: { shareToken?: string } = {}) {
  const view = render(
    <MemoryRouter>
      <Markdown markdown={MD} space="eng" pagePath="a.md" {...extra} />
      <Where />
    </MemoryRouter>,
  );
  const link = (text: string) => Array.from(view.container.querySelectorAll('a')).find((a) => a.textContent === text)!;
  return { ...view, link };
}

const card = () => document.querySelector<HTMLElement>('.cm-folio-preview');

beforeEach(async () => {
  await i18next.changeLanguage('en');
  clearPreviewCache();
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('reading hover preview', () => {
  it('shows the card after a rest on an internal link, not before', async () => {
    stubFetch();
    const { link } = setup();
    fireEvent.mouseOver(link('Alpha'));
    await new Promise((r) => setTimeout(r, 100));
    expect(card()).toBeNull();
    await waitFor(() => expect(card()?.textContent).toContain('Alpha body text.'), { timeout: 2000 });
    expect(card()!.textContent).toContain('Alpha page');
    expect(card()!.querySelector('.cm-folio-preview__btn')?.textContent).toBe('Open');
  });

  it('stays while the pointer moves onto the card, and closes when it leaves', async () => {
    stubFetch();
    const { link } = setup();
    fireEvent.mouseOver(link('Alpha'));
    await waitFor(() => expect(card()?.querySelector('.cm-folio-preview__body')).toBeTruthy(), { timeout: 2000 });
    fireEvent.mouseOut(link('Alpha'), { relatedTarget: card() });
    await new Promise((r) => setTimeout(r, 300));
    expect(card()).not.toBeNull();
    fireEvent.mouseLeave(card()!);
    await waitFor(() => expect(card()).toBeNull(), { timeout: 1000 });
  });

  it('closes on Escape', async () => {
    stubFetch();
    const { link } = setup();
    fireEvent.mouseOver(link('Alpha'));
    await waitFor(() => expect(card()).not.toBeNull(), { timeout: 2000 });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(card()).toBeNull();
  });

  it('Open navigates in-app', async () => {
    stubFetch();
    const { link, getByTestId } = setup();
    fireEvent.mouseOver(link('Alpha'));
    await waitFor(() => expect(card()?.querySelector('.cm-folio-preview__btn')).toBeTruthy(), { timeout: 2000 });
    fireEvent.click(card()!.querySelector('.cm-folio-preview__btn')!);
    expect(getByTestId('where').textContent).toBe('/s/eng/p/A');
    expect(card()).toBeNull();
  });

  it('"Open in new tab" opens the in-app URL in a new tab', async () => {
    stubFetch();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const { link } = setup();
    fireEvent.mouseOver(link('Alpha'));
    await waitFor(() => expect(card()?.querySelectorAll('.cm-folio-preview__btn').length).toBe(2), { timeout: 2000 });
    const button = card()!.querySelector<HTMLButtonElement>('.cm-folio-preview__btn--icon')!;
    expect(button.title).toBe('Open in new tab');
    fireEvent.click(button);
    expect(open).toHaveBeenCalledWith('/s/eng/p/A', '_blank', 'noopener');
  });

  it('shows no card for external links or e-mail addresses', async () => {
    const fetchFn = stubFetch();
    const { link } = setup();
    fireEvent.mouseOver(link('site'));
    fireEvent.mouseOver(link('mail'));
    await new Promise((r) => setTimeout(r, 600));
    expect(card()).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('shows no card on a share page', async () => {
    const fetchFn = stubFetch();
    const { link } = setup({ shareToken: 'tok' });
    fireEvent.mouseOver(link('Alpha'));
    await new Promise((r) => setTimeout(r, 600));
    expect(card()).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('shows no card on a touch device', async () => {
    stubFetch();
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: true, media: q, addEventListener() {}, removeEventListener() {} }));
    const { link } = setup();
    fireEvent.mouseOver(link('Alpha'));
    await new Promise((r) => setTimeout(r, 600));
    expect(card()).toBeNull();
  });
});

describe('reading new-tab clicks', () => {
  function fakeTab() {
    return { location: { href: '' }, close: vi.fn(), opener: {} } as unknown as Window;
  }

  for (const [name, init] of [
    ['Cmd+click', { metaKey: true }],
    ['Ctrl+click', { ctrlKey: true }],
  ] as const) {
    it(`${name} opens the resolved page in a new tab, synchronously`, async () => {
      stubFetch();
      const tab = fakeTab();
      const open = vi.spyOn(window, 'open').mockReturnValue(tab);
      const { link, getByTestId } = setup();
      fireEvent.click(link('Alpha'), init);
      expect(open).toHaveBeenCalledTimes(1); // opened before the resolve answers
      await waitFor(() => expect(tab.location.href).toBe('/s/eng/p/A'));
      expect(getByTestId('where').textContent).toBe('/');
    });
  }

  it('closes the pre-opened tab when the page does not resolve', async () => {
    stubFetch();
    const tab = fakeTab();
    vi.spyOn(window, 'open').mockReturnValue(tab);
    const { container } = render(
      <MemoryRouter>
        <Markdown markdown="[Gone](gone.md)" space="eng" pagePath="a.md" />
      </MemoryRouter>,
    );
    fireEvent.click(container.querySelector('a')!, { metaKey: true });
    await waitFor(() => expect(tab.close).toHaveBeenCalled());
  });

  it('macOS Ctrl+click arrives as a context menu: no menu, a new tab', async () => {
    stubFetch();
    const tab = fakeTab();
    const open = vi.spyOn(window, 'open').mockReturnValue(tab);
    const { link } = setup();
    const notPrevented = fireEvent.contextMenu(link('Alpha'), { ctrlKey: true, button: 0 });
    expect(notPrevented).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(tab.location.href).toBe('/s/eng/p/A'));
  });

  it('a real right-click keeps the browser menu', () => {
    stubFetch();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const { link } = setup();
    expect(fireEvent.contextMenu(link('Alpha'), { button: 2 })).toBe(true);
    expect(open).not.toHaveBeenCalled();
  });

  it('middle click opens a new tab', async () => {
    stubFetch();
    const tab = fakeTab();
    vi.spyOn(window, 'open').mockReturnValue(tab);
    const { link } = setup();
    fireEvent(link('Alpha'), new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
    await waitFor(() => expect(tab.location.href).toBe('/s/eng/p/A'));
  });

  it('an in-app nav link (wikilink / folio URL) opens its own URL', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const { container } = setup();
    // The sanitizer owns attributes in markdown; wikilinks get this one from the rehype pass, so plant it.
    const a = document.createElement('a');
    a.setAttribute('data-folio-nav', '/s/eng/p/XYZ#sec');
    a.href = '/s/eng/p/XYZ#sec';
    a.textContent = 'Wiki';
    container.querySelector('.folio-markdown')!.appendChild(a);
    fireEvent.click(a, { ctrlKey: true });
    expect(open).toHaveBeenCalledWith('/s/eng/p/XYZ#sec', '_blank', 'noopener');
  });
});

describe('reading links inside a table cell', () => {
  const TABLE = '| Name | Link |\n| --- | --- |\n| one | [Alpha](alpha.md) and [site](https://example.com) |\n';

  function setupTable() {
    const view = render(
      <MemoryRouter>
        <Markdown markdown={TABLE} space="eng" pagePath="a.md" />
        <Where />
      </MemoryRouter>,
    );
    const link = (text: string) => Array.from(view.container.querySelectorAll('td a')).find((a) => a.textContent === text)!;
    return { ...view, link };
  }

  it('shows the page card over a link in a cell', async () => {
    stubFetch();
    const { link } = setupTable();
    fireEvent.mouseOver(link('Alpha'));
    await waitFor(() => expect(card()?.textContent).toContain('Alpha body text.'), { timeout: 2000 });
  });

  it('a click follows the page link, a Cmd+click opens a new tab', async () => {
    stubFetch();
    const tab = { location: { href: '' }, close: vi.fn(), opener: {} } as unknown as Window;
    const open = vi.spyOn(window, 'open').mockReturnValue(tab);
    const { link, getByTestId } = setupTable();
    fireEvent.click(link('Alpha'), { metaKey: true });
    expect(open).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(tab.location.href).toBe('/s/eng/p/A'));
    fireEvent.click(link('Alpha'));
    await waitFor(() => expect(getByTestId('where').textContent).toBe('/s/eng/p/A'));
  });

  it('draws an external link in a cell as a real anchor with its address', () => {
    stubFetch();
    const { link } = setupTable();
    expect(link('site').getAttribute('href')).toBe('https://example.com');
  });
});
