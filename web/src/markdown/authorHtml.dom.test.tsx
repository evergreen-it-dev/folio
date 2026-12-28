// @vitest-environment jsdom
/**
 * Raw HTML in a page: what its author may choose about links and boxes. The address a link shows is the address it
 * opens, a page it opens gets no handle on this tab, and page content stays inside the page.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import i18next from 'i18next';
import { Markdown, type MarkdownProps } from './index';
import { renderMarkdownToHtml } from './pipeline';

beforeEach(async () => {
  await i18next.changeLanguage('en');
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Where() {
  return <output>{useLocation().pathname}</output>;
}

const PUBLIC_SITE: MarkdownProps['publicSite'] = {
  space: 'eng',
  pageUrl: (id) => `/public/eng/p/${id}`,
  homeUrl: '/public/eng',
  resolvePath: () => Promise.reject(new Error('not found')),
};

/** The places a page is read in. An embedded note goes through the same component as its host page. */
const READERS: Array<[string, Partial<MarkdownProps>]> = [
  ['a member', {}],
  ['a guest of a share link', { shareToken: 'tok' }],
  ['a visitor of a public site', { publicSite: PUBLIC_SITE }],
];

function draw(markdown: string, props: Partial<MarkdownProps> = {}) {
  return render(
    <MemoryRouter initialEntries={['/here']}>
      <Markdown markdown={markdown} space="eng" pagePath="a.md" {...props} />
      <Where />
    </MemoryRouter>,
  );
}

const hostOf = (address: string) => new URL(address, window.location.origin).host;

describe('a link written as raw HTML', () => {
  const PRESSES: Array<[string, (link: HTMLElement) => void]> = [
    ['Ctrl+click', (link) => fireEvent.click(link, { ctrlKey: true })],
    ['middle click', (link) => fireEvent(link, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }))],
    ['macOS Ctrl+click', (link) => fireEvent.contextMenu(link, { ctrlKey: true, button: 0 })],
  ];

  it.each(READERS.flatMap(([reader, props]) => PRESSES.map(([name, press]) => [name, reader, props, press] as const)))(
    '%s by %s never opens a host other than the one the link shows',
    (_name, _reader, props, press) => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      draw('<a href="/s/eng/p/HOME" data-folio-nav="https://other.example/">Team home</a>', props);
      const link = screen.getByText('Team home');
      expect(hostOf(link.getAttribute('href')!)).toBe(window.location.host);
      press(link);
      for (const [address] of open.mock.calls) expect(hostOf(String(address))).toBe(window.location.host);
    },
  );

  it.each(READERS)('does not lead %s to another page than the one it shows', (_reader, props) => {
    draw('<a href="/s/eng/p/HOME" data-folio-nav="/s/eng/p/OTHER">Team home</a>', props);
    const link = screen.getByText('Team home');
    fireEvent.click(link);
    // Followed in the app (a public site rewrites the address first) or left to the browser.
    expect([link.getAttribute('href'), '/here']).toContain(screen.getByRole('status').textContent);
  });

  it('carries no hook of the application, on any element', () => {
    const hooks = ['nav="/x"', 'link="x.md"', 'file=""', 'embed="P1"'].map((hook) => `data-folio-${hook}`).join(' ');
    const more = 'data-embed-fragment="x" data-embed-label="x" data-wikilink-state="unresolved" data-wikilink-self="x"';
    const html = renderMarkdownToHtml(`<div ${hooks} ${more}>\n\n<a href="/s/eng/p/HOME" ${hooks} ${more}>Home</a>\n\n</div>`, { space: 'eng', pagePath: 'a.md', shareToken: 'tok' });
    expect(html).toContain('<a href="/s/eng/p/HOME">Home</a>');
    expect(html).not.toMatch(/data-(?:folio|embed|wikilink)/);
  });

  it.each([
    ['a scheme', 'https://other.example/'],
    ['two slashes', '//other.example/'],
    ['a slash and a backslash', '/\\other.example/'],
    ['two backslashes', '\\\\other.example/'],
    ['a slash, a tab and a slash', '/&#9;/other.example/'],
  ])('to another host by %s gives the opened page no handle on this tab', (_name, href) => {
    draw(`<a href="${href}" target="help" rel="opener">Help</a>`);
    const link = screen.getByText('Help') as HTMLAnchorElement;
    // jsdom parses the address as a browser does.
    expect(link.host).toBe('other.example');
    expect(link.target).toBe('_blank');
    expect(link.rel).toBe('noopener noreferrer');
  });

  it('chooses neither the window nor the relation of a link that stays here', () => {
    draw('<a href="/s/eng/p/HOME" target="help" rel="opener">Team home</a>');
    const link = screen.getByText('Team home') as HTMLAnchorElement;
    expect([link.target, link.rel]).toEqual(['', '']);
  });
});

describe('a class written in raw HTML', () => {
  it.each(READERS)('cannot borrow a class of the application that covers the window of %s', (_reader, props) => {
    // The style sheet of the reading view fixes this class over the whole window (the image viewer).
    const css = readFileSync(resolve(process.cwd(), 'web/src/markdown/markdown.css'), 'utf8');
    expect(css).toMatch(/\n\.folio-lightbox \{[^}]*position: fixed;[^}]*inset: 0;/);
    const { container } = draw('<div class="folio-lightbox fixed inset-0"><a href="https://other.example/">Your session has expired. Sign in again.</a></div>', props);
    expect(container.textContent).toContain('Your session has expired');
    expect(container.querySelector('.folio-lightbox, .fixed, .inset-0')).toBeNull();
  });

  it('keeps the ones Folio saves in pages, and drops the rest of the same list', () => {
    const { container } = draw(
      '<table><tr><td class="folio-bg-teal fixed">a</td><td><span class="folio-status folio-status--red folio-modal">b</span></td></tr></table>\n\n<mark class="folio-hl folio-hl-green">c</mark>',
    );
    expect(container.querySelector('td')!.className).toBe('folio-bg-teal');
    expect(container.querySelector('td span')!.className).toBe('folio-status folio-status--red');
    expect(container.querySelector('mark')!.className).toBe('folio-hl folio-hl-green');
  });

  it('leaves footnotes as they were', () => {
    const { container } = draw('Text[^1].\n\n[^1]: Note.');
    expect(container.querySelector('section.footnotes h2.sr-only')).not.toBeNull();
    expect(container.querySelector('section.footnotes a.data-footnote-backref')).not.toBeNull();
  });
});
