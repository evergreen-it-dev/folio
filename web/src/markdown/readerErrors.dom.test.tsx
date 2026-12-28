// @vitest-environment jsdom
/**
 * Text that makes the reading view throw takes the page away from everybody: the error screen stands where the page and
 * its mode switch were, on public sites and in pages of other people that embed the note.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { ReadingWithToc } from '../app/outline/ReadingToc';
import { ErrorBoundary } from '../app/ui/ErrorBoundary';
import { clearEmbedCache, EmbedView } from './EmbedView';
import { extractHeadings } from './headings';
import { Markdown } from './index';
import { clearMentionIndex } from './mentionIndex';
import { extractNotes } from './notes';
import { extractTodos } from './todos';

const INHERITED = Object.getOwnPropertyNames(Object.prototype);
/** Every place of a page where a name typed by its author is looked up, with a name nobody knows as the control. */
const FORMS: [string, (name: string) => string][] = [
  ['text directive', (name) => `before :${name}[label] after`],
  ['leaf directive', (name) => `::${name}`],
  ['container directive', (name) => `:::${name}\ninside\n:::`],
  ['callout type', (name) => `> [!${name}] Title\n> inside`],
  ['callout colour', (name) => `> [!note|${name}] Title\n> inside`],
  ['badge colour', (name) => `:status[Done]{color=${name}}`],
  ['highlight colour', (name) => `==words=={.${name}}`],
  ['highlight colour in a table', (name) => `| a |\n| --- |\n| ==words=={.${name}} |`],
];

function show(children: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ErrorBoundary fallback={(error) => <p>crashed: {String(error)}</p>}>{children}</ErrorBoundary>
      </MemoryRouter>
    </QueryClientProvider>,
  ).container;
}

beforeEach(async () => {
  await i18next.changeLanguage('en');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearMentionIndex();
  clearEmbedCache();
});

describe('a name that every JavaScript object inherits', () => {
  it.each(FORMS)('is an unknown one as a %s', (_form, source) => {
    const drawn = (name: string) => {
      const { innerHTML } = show(<Markdown markdown={source(name)} space="eng" pagePath="a.md" />);
      cleanup();
      return innerHTML.replaceAll(new RegExp(name.replaceAll('_', ''), 'gi'), 'NAME');
    };
    // `__name__` is also bold text, so it has a control of its own.
    const controls = { plain: drawn('unknown'), bold: drawn('__unknown__') };
    expect(controls.plain + controls.bold).not.toContain('crashed');
    expect(INHERITED.filter((name) => drawn(name) !== (name.startsWith('__') ? controls.bold : controls.plain))).toEqual([]);
  });

  it('leaves a page that embeds such a note standing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ id: 'N1', space: 'eng', path: 'note.md', title: 'Note', markdown: '::valueOf\n\ninside' }), { headers: { 'Content-Type': 'application/json' } })));
    const container = show(
      <>
        <p>text of the host page</p>
        <EmbedView pageId="N1" fragment={null} label="Note" depth={1} chain={['P1']} />
      </>,
    );
    await waitFor(() => expect(container.textContent).toMatch(/inside|crashed/));
    expect(container.textContent).toContain('text of the host page');
  });
});

describe('a page nested too deeply to be drawn', () => {
  it.each([
    ['HTML blocks', '<details>\n\n'.repeat(6000)],
    ['quotes', '>'.repeat(6000)],
  ])('is shown as it was written: %s', (_what, deep) => {
    const page = `---\nicon: x\n---\nbefore <b>&\n\n${deep}after`;
    const pre = show(<Markdown markdown={page} space="eng" pagePath="a.md" />).querySelector('.folio-markdown pre');
    expect(pre?.textContent).toBe(page.slice(page.indexOf('before')));
  }, 60_000);

  it('has no outline, and the frame of the table of contents stands', () => {
    const page = `# One\n\n- [ ] TODO\n\n${'>'.repeat(6000)}after`;
    expect(show(<ReadingWithToc markdown={page} title="One">the page</ReadingWithToc>).textContent).toContain('the page');
    expect([extractHeadings(page), extractNotes(page), extractTodos(page)]).toEqual([[], [], []]);
  }, 60_000);
});
