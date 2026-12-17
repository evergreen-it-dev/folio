// @vitest-environment jsdom
/**
 * Link cards with an action button (page, wikilink, e-mail, external address)
 * and Cmd/Ctrl+click opening of every kind of link.
 */
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { editorServicesFacet, type EditorServices } from './editor-services';
import { livePreview, livePreviewConfig } from './live-preview';
import { clearPreviewCache, clearWikilinkPreviewCache, linkPreview } from './link-preview';
import { classifyDestination, linkTargetAt } from './link-target';
import { markdownEditorExtensions } from './markdown-setup';
import { clearPageLinksCache } from '../markdown/wikilinks';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const CTX = { space: 'eng', pagePath: 'a/b.md', pageId: 'P1' };
const DOC = [
  'Page [Alpha](alpha.md) ok.',
  'Wiki [[Alpha page]] ok.',
  'Mail helpdesk@varus.ua ok.',
  'Link [site](https://example.com/x) ok.',
  'Bare https://example.org/y ok.',
  'Tagged <mailto:a@b.co> ok.',
].join('\n');
const at = (needle: string) => DOC.indexOf(needle) + 2;
const views: EditorView[] = [];
const openPage = vi.fn();

function stubFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = new URL(url, 'http://localhost');
      if (u.pathname === '/api/resolve') {
        return new Response(JSON.stringify({ id: 'A', title: 'Alpha page', path: 'a/alpha.md' }));
      }
      if (u.pathname === '/api/pages/P1/meta') {
        return new Response(
          JSON.stringify({
            links: [
              { linkPath: 'Alpha page', targetPath: 'a/alpha.md', targetPageId: 'A', syntax: 'wikilink', kind: 'page', fragment: null },
            ],
          }),
        );
      }
      return new Response(JSON.stringify({ id: 'A', title: 'Alpha page', path: 'a/alpha.md', markdown: '# Alpha page\n\nAlpha body.' }));
    }),
  );
}

function mount(live = true): EditorView {
  const services: EditorServices = { openMermaidEditor() {}, createChildPage: async () => null, openPage };
  const view = new EditorView({
    state: EditorState.create({
      doc: DOC,
      extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(live, CTX), linkPreview(), editorServicesFacet.of(services)],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function hoverAt(view: EditorView, pos: number): void {
  vi.spyOn(view, 'posAtCoords').mockReturnValue(pos);
  vi.spyOn(view, 'coordsAtPos').mockReturnValue({ left: 0, right: 10, top: 0, bottom: 10 });
  vi.spyOn(view, 'coordsForChar').mockReturnValue({ left: 0, right: 10, top: 0, bottom: 10 });
  view.contentDOM.querySelector('.cm-line')!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 5, clientY: 5 }));
}

async function open(view: EditorView, pos: number): Promise<HTMLElement | null> {
  hoverAt(view, pos);
  await vi.advanceTimersByTimeAsync(450);
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
  return document.querySelector<HTMLElement>('.cm-folio-preview');
}

const button = () => document.querySelector<HTMLButtonElement>('.cm-folio-preview__btn');

beforeEach(() => {
  vi.useFakeTimers();
  clearPreviewCache();
  clearWikilinkPreviewCache();
  clearPageLinksCache();
  openPage.mockClear();
  stubFetch();
});

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('link detection', () => {
  it('classifies destinations', () => {
    expect(classifyDestination('mailto:a@b.co?subject=x', 'p.md')).toMatchObject({ kind: 'mail', address: 'a@b.co' });
    expect(classifyDestination('a@b.co', 'p.md')).toMatchObject({ kind: 'mail', href: 'mailto:a@b.co' });
    expect(classifyDestination('https://x.io/a', 'p.md')).toEqual({ kind: 'web', href: 'https://x.io/a' });
    expect(classifyDestination('x.md', 'a/p.md')).toEqual({ kind: 'page', path: 'a/x.md' });
    expect(classifyDestination('#top', 'p.md')).toBeNull();
  });

  it('finds every kind under the pointer', () => {
    const view = mount();
    expect(linkTargetAt(view, at('Alpha]'))?.kind).toBe('page');
    expect(linkTargetAt(view, at('Alpha page]]'))).toMatchObject({ kind: 'wikilink', path: 'Alpha page' });
    expect(linkTargetAt(view, at('helpdesk'))).toMatchObject({ kind: 'mail', address: 'helpdesk@varus.ua' });
    expect(linkTargetAt(view, at('site]'))).toMatchObject({ kind: 'web', href: 'https://example.com/x' });
    expect(linkTargetAt(view, at('https://example.org'))).toMatchObject({ kind: 'web' });
    expect(linkTargetAt(view, at('a@b.co'))).toMatchObject({ kind: 'mail', address: 'a@b.co' });
    expect(linkTargetAt(view, at('Intro'))).toBeNull();
  });
});

describe('cards with buttons', () => {
  for (const live of [true, false]) {
    it(`page card opens the page in-app (${live ? 'live' : 'source'})`, async () => {
      const view = mount(live);
      expect(await open(view, at('Alpha]'))).not.toBeNull();
      expect(document.body.textContent).toContain('Alpha body.');
      button()!.click();
      expect(openPage).toHaveBeenCalledWith('/s/eng/p/A');
    });
  }

  it('wikilink card previews the page and opens it in-app', async () => {
    const view = mount();
    expect(await open(view, at('Alpha page]]'))).not.toBeNull();
    expect(document.body.textContent).toContain('Alpha body.');
    button()!.click();
    expect(openPage).toHaveBeenCalledWith('/s/eng/p/A');
  });

  it('e-mail card shows the address and a Write button', async () => {
    const view = mount();
    const card = await open(view, at('helpdesk'));
    expect(card!.textContent).toContain('helpdesk@varus.ua');
    expect(button()!.textContent).toBe('Write');
    expect(document.querySelectorAll('.cm-folio-preview__btn')).toHaveLength(1);
  });

  it('external card shows the address and an Open button that opens a new tab', async () => {
    const view = mount();
    const win = vi.spyOn(window, 'open').mockReturnValue(null);
    const card = await open(view, at('site]'));
    expect(card!.textContent).toContain('https://example.com/x');
    button()!.click();
    expect(win).toHaveBeenCalledWith('https://example.com/x', '_blank', 'noopener,noreferrer');
  });

  it('external card also has the new-tab icon, which opens the address and closes the card', async () => {
    const view = mount();
    const win = vi.spyOn(window, 'open').mockReturnValue(null);
    await open(view, at('site]'));
    const buttons = document.querySelectorAll<HTMLButtonElement>('.cm-folio-preview__btn');
    // Open, the new-tab icon, then Edit and Remove for a markdown link in the text.
    expect(buttons).toHaveLength(4);
    expect(buttons[1].title).toBe('Open in new tab');
    expect([buttons[2].title, buttons[3].title]).toEqual(['Edit link', 'Remove link']);
    buttons[1].click();
    expect(win).toHaveBeenCalledWith('https://example.com/x', '_blank', 'noopener,noreferrer');
    expect(document.querySelector('.cm-folio-preview')).toBeNull();
  });
});

describe('modifier click', () => {
  const mac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const mod = mac ? { metaKey: true } : { ctrlKey: true };

  function click(view: EditorView, pos: number, init: MouseEventInit = mod): MouseEvent {
    vi.spyOn(view, 'posAtCoords').mockReturnValue(pos);
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ...init });
    view.contentDOM.querySelector('.cm-line')!.dispatchEvent(event);
    return event;
  }

  it('opens an external link in a new tab and keeps the caret', () => {
    const view = mount();
    const win = vi.spyOn(window, 'open').mockReturnValue(null);
    const event = click(view, at('site]'));
    expect(event.defaultPrevented).toBe(true);
    expect(win).toHaveBeenCalledWith('https://example.com/x', '_blank', 'noopener,noreferrer');
    expect(view.state.selection.main.head).toBe(0);
  });

  it('opens a bare URL and leaves a plain click alone', () => {
    const view = mount();
    const win = vi.spyOn(window, 'open').mockReturnValue(null);
    click(view, at('https://example.org'), {});
    expect(win).not.toHaveBeenCalled();
    click(view, at('https://example.org'));
    expect(win).toHaveBeenCalledWith('https://example.org/y', '_blank', 'noopener,noreferrer');
  });

  it('opens a page link as the in-app page in a new tab', async () => {
    const view = mount();
    const tab = { opener: {} as unknown, location: { href: '' }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    click(view, at('Alpha]'));
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(tab.location.href).toBe('/s/eng/p/A');
    expect(tab.opener).toBeNull();
  });

  it('opens a wikilink as the in-app page in a new tab', async () => {
    const view = mount();
    const tab = { opener: {} as unknown, location: { href: '' }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    click(view, at('Alpha page]]'));
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(tab.location.href).toBe('/s/eng/p/A');
  });
});

describe('isOpenModifier', () => {
  it('takes Cmd or Ctrl on any platform, but not both or with Shift/Alt', async () => {
    const { isOpenModifier } = await import('./link-open');
    const ev = (o: Partial<Record<'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey', boolean>>) => ({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...o });
    expect(isOpenModifier(ev({ metaKey: true }))).toBe(true);
    expect(isOpenModifier(ev({ ctrlKey: true }))).toBe(true);
    expect(isOpenModifier(ev({ metaKey: true, ctrlKey: true }))).toBe(false);
    expect(isOpenModifier(ev({ ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(isOpenModifier(ev({}))).toBe(false);
  });
});
