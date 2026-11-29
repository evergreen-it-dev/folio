// @vitest-environment jsdom
/**
 * The page-link hover card in a live editor: it opens over the link, keeps the
 * "Loading…" state until the page arrives, and is not closed by the click that
 * puts the caret into the link (the report: the card vanished under the click
 * and only a later hover brought it back).
 */
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { livePreview, livePreviewConfig } from './live-preview';
import { clearPreviewCache, linkPreview } from './link-preview';
import { markdownEditorExtensions } from './markdown-setup';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const CTX = { space: 'eng', pagePath: 'a/b.md', pageId: 'P1' };
const DOC = 'Intro [Alpha](alpha.md) and [Beta](beta.md) end.';
const ALPHA = DOC.indexOf('Alpha');
const BETA = DOC.indexOf('Beta');
const views: EditorView[] = [];

const pages: Record<string, { id: string; title: string; markdown: string }> = {
  'a/alpha.md': {
    id: 'A',
    title: 'Alpha page',
    markdown: '# Alpha page\n\nAlpha body text.',
  },
  'a/beta.md': {
    id: 'B',
    title: 'Beta page',
    markdown: '# Beta page\n\nBeta body text.',
  },
};

let release: Array<() => void> = [];

function stubFetch(delayed: boolean): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (delayed) await new Promise<void>((resolve) => release.push(resolve));
      const u = new URL(url, 'http://localhost');
      if (u.pathname === '/api/resolve') {
        const page = pages[u.searchParams.get('path')!];
        return page
          ? new Response(
              JSON.stringify({
                id: page.id,
                title: page.title,
                path: u.searchParams.get('path'),
              }),
            )
          : new Response('', { status: 404 });
      }
      const page = Object.values(pages).find((p) => u.pathname.endsWith(`/${p.id}`))!;
      return new Response(JSON.stringify({ markdown: page.markdown }));
    }),
  );
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function settle(): Promise<void> {
  // Each pending fetch is released in turn; the loader awaits two of them.
  for (let i = 0; i < 6; i++) {
    const batch = release;
    release = [];
    batch.forEach((fn) => fn());
    await vi.advanceTimersByTimeAsync(0);
    await flush();
  }
}

function mount(): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc: DOC,
      extensions: [
        markdownEditorExtensions(),
        livePreview,
        livePreviewConfig(true, CTX),
        linkPreview(),
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

/** Pretend the pointer is at document position `pos` (jsdom has no layout). */
function hoverAt(view: EditorView, pos: number): void {
  vi.spyOn(view, 'posAtCoords').mockReturnValue(pos);
  vi.spyOn(view, 'coordsAtPos').mockReturnValue({
    left: 0,
    right: 10,
    top: 0,
    bottom: 10,
  });
  vi.spyOn(view, 'coordsForChar').mockReturnValue({
    left: 0,
    right: 10,
    top: 0,
    bottom: 10,
  });
  const line = view.contentDOM.querySelector('.cm-line')!;
  line.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 5, clientY: 5 }));
}

const card = () => document.querySelector<HTMLElement>('.cm-folio-preview');

beforeEach(() => {
  vi.useFakeTimers();
  clearPreviewCache();
  release = [];
});

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('link hover card', () => {
  it('opens on the first hover, shows loading, then the page, and survives the click', async () => {
    stubFetch(true);
    const view = mount();
    hoverAt(view, ALPHA);
    await vi.advanceTimersByTimeAsync(450);
    expect(card()).not.toBeNull();
    expect(card()!.classList.contains('cm-folio-preview--loading')).toBe(true);

    // The click moves the caret into the link while the page is still loading.
    view.dispatch({ selection: EditorSelection.single(ALPHA + 2) });
    await vi.advanceTimersByTimeAsync(50);
    expect(card()).not.toBeNull();

    await settle();
    expect(card()!.classList.contains('cm-folio-preview--loading')).toBe(false);
    expect(card()!.textContent).toContain('Alpha page');
    expect(card()!.textContent).toContain('Alpha body text.');
    expect(card()!.textContent).not.toContain('Loading');
  });

  it('keeps the card while the caret moves within the same link', async () => {
    stubFetch(false);
    const view = mount();
    hoverAt(view, ALPHA);
    await vi.advanceTimersByTimeAsync(450);
    await settle();
    expect(card()!.textContent).toContain('Alpha body text.');

    view.dispatch({ selection: EditorSelection.single(ALPHA + 1) });
    view.dispatch({ selection: EditorSelection.single(ALPHA + 3) });
    await vi.advanceTimersByTimeAsync(50);
    expect(card()!.textContent).toContain('Alpha body text.');
  });

  it('shows a cached page at once, not stuck on loading', async () => {
    stubFetch(false);
    const view = mount();
    hoverAt(view, ALPHA);
    await vi.advanceTimersByTimeAsync(450);
    await settle();
    view.dispatch({ effects: [] });
    view.contentDOM.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }));
    view.dom.dispatchEvent(new MouseEvent('mouseleave'));
    await vi.advanceTimersByTimeAsync(50);
    expect(card()).toBeNull();

    hoverAt(view, ALPHA);
    await vi.advanceTimersByTimeAsync(450);
    await flush();
    expect(card()!.classList.contains('cm-folio-preview--loading')).toBe(false);
    await settle();
    expect(card()!.textContent).toContain('Alpha body text.');
  });

  it('switches to another link and closes when the pointer leaves', async () => {
    stubFetch(false);
    const view = mount();
    hoverAt(view, ALPHA);
    await vi.advanceTimersByTimeAsync(450);
    await settle();
    expect(card()!.textContent).toContain('Alpha body text.');

    vi.spyOn(view, 'posAtCoords').mockReturnValue(BETA);
    view.dom.dispatchEvent(new MouseEvent('mouseleave'));
    await vi.advanceTimersByTimeAsync(50);
    expect(card()).toBeNull();

    hoverAt(view, BETA);
    await vi.advanceTimersByTimeAsync(450);
    await settle();
    expect(card()!.textContent).toContain('Beta body text.');
    expect(card()!.textContent).not.toContain('Alpha body');

    view.dom.dispatchEvent(new MouseEvent('mouseleave'));
    await vi.advanceTimersByTimeAsync(50);
    expect(card()).toBeNull();
  });

  it('closes when the document is edited', async () => {
    stubFetch(false);
    const view = mount();
    hoverAt(view, ALPHA);
    await vi.advanceTimersByTimeAsync(450);
    await settle();
    expect(card()).not.toBeNull();
    view.dispatch({ changes: { from: 0, insert: 'x' } });
    await vi.advanceTimersByTimeAsync(50);
    expect(card()).toBeNull();
  });
});
