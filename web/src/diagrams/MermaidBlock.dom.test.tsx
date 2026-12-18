// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { rangesInRendered } from '../editor/comment-reading';

const renderMock = vi.fn(async (_id: string, code: string) => ({
  svg: `<svg data-code="${code.replace(/"/g, '&quot;')}"></svg>`,
  bindFunctions: undefined,
}));
const initializeMock = vi.fn();

vi.mock('mermaid', () => ({
  default: {
    initialize: initializeMock,
    render: renderMock,
  },
}));

const { MermaidBlock } = await import('./MermaidBlock');

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await i18next.changeLanguage('en');
});

const activeRoots: Array<{ root: Root; container: HTMLElement }> = [];

beforeEach(() => {
  renderMock.mockClear();
  document.documentElement.setAttribute('data-theme', 'light');
});

afterEach(() => {
  for (const { root, container } of activeRoots.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  document.documentElement.removeAttribute('data-theme');
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

function pointerEvent(
  type: 'pointerdown' | 'pointermove' | 'pointerup',
  init: { button?: number; clientX?: number; clientY?: number; pointerId?: number } = {},
): PointerEvent {
  const { button = 0, clientX = 0, clientY = 0, pointerId = 1 } = init;
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button, clientX, clientY });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  return event as unknown as PointerEvent;
}

async function mountBlock(props: { code: string; interactive?: boolean }) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  activeRoots.push({ root, container });
  await act(async () => {
    root.render(<MermaidBlock {...props} />);
  });
  await flush();
  return {
    container,
    rerender: async (next: { code: string; interactive?: boolean }) => {
      await act(async () => {
        root.render(<MermaidBlock {...next} />);
      });
      await flush();
    },
  };
}

describe('MermaidBlock', () => {
  // 001-AC1, 001-AC2, 001-AC3
  it('001-AC1 001-AC2 001-AC3: renders interactive toolbar, handles zoom buttons, wheel modifier, pan, and zoomed toolbar visibility', async () => {
    const { container } = await mountBlock({ code: 'flowchart TD\n  A --> B' });

    const host = container.querySelector<HTMLElement>('[data-zoomed]')!;
    const stage = host.firstElementChild as HTMLElement;
    const toolbar = container.querySelector<HTMLElement>('[role="toolbar"]')!;
    const zoomOutBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Zoom out"]')!;
    const resetBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Fit the diagram"]')!;
    const zoomInBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!;

    expect(container.querySelector('svg')?.getAttribute('data-code')).toBe('flowchart TD\n  A --> B');
    // Inline overflow-hidden hosts must not set overscroll-contain (blocks Chromium wheel scroll chaining).
    expect(host.className).not.toContain('overscroll-contain');
    expect(resetBtn.textContent).toBe('100%');
    expect(toolbar.className).toContain('opacity-0');
    expect(toolbar.className).toContain('group-hover:opacity-100');
    // Touch devices have no hover: the toolbar must stay reachable there; print must drop it and the stage crop.
    expect(toolbar.className).toContain('[@media(hover:none)]:opacity-100');
    expect(toolbar.className).toContain('print:hidden');
    expect(host.firstElementChild!.className).toContain('print:transform-none!');

    // Zoom in via toolbar updates percentage, transform, and keeps toolbar always visible.
    act(() => zoomInBtn.click());
    expect(resetBtn.textContent).toBe('125%');
    expect(stage.style.transform).toContain('scale(1.25)');
    expect(toolbar.className).toContain('opacity-100');
    expect(toolbar.className).not.toContain('opacity-0');

    // Zoom out returns to 100% and restores hover visibility.
    act(() => zoomOutBtn.click());
    expect(resetBtn.textContent).toBe('100%');
    expect(stage.style.transform).toContain('scale(1)');
    expect(toolbar.className).toContain('opacity-0');

    // Plain wheel does not zoom; Ctrl+wheel zooms.
    const plainWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -200 });
    act(() => {
      host.dispatchEvent(plainWheel);
    });
    expect(plainWheel.defaultPrevented).toBe(false);
    expect(resetBtn.textContent).toBe('100%');

    const ctrlWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -200, ctrlKey: true });
    act(() => {
      host.dispatchEvent(ctrlWheel);
    });
    expect(ctrlWheel.defaultPrevented).toBe(true);
    expect(resetBtn.textContent).not.toBe('100%');

    // Reset button restores 100% and origin.
    act(() => resetBtn.click());
    expect(resetBtn.textContent).toBe('100%');
    expect(stage.style.transform).toMatch(/^translate\(0px(, 0px)?\) scale\(1\)$/);

    // Drag pan updates translate and keeps toolbar visible.
    act(() => {
      host.dispatchEvent(pointerEvent('pointerdown', { clientX: 20, clientY: 20 }));
      host.dispatchEvent(pointerEvent('pointermove', { clientX: 60, clientY: 45 }));
      host.dispatchEvent(pointerEvent('pointerup', { clientX: 60, clientY: 45 }));
    });
    expect(stage.style.transform).toBe('translate(40px, 25px) scale(1)');
    expect(toolbar.className).toContain('opacity-100');
    expect(toolbar.className).not.toContain('opacity-0');
  });

  // 001-AC4
  it('001-AC4: resets viewport when code changes, but preserves zoom and pan on theme-only re-renders', async () => {
    const { container, rerender } = await mountBlock({ code: 'flowchart TD\n  A --> B' });

    const host = container.querySelector<HTMLElement>('[data-zoomed]')!;
    const stage = host.firstElementChild as HTMLElement;
    const zoomInBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!;
    const resetBtn = () => container.querySelector<HTMLButtonElement>('button[aria-label="Fit the diagram"]')!;

    act(() => zoomInBtn.click());
    act(() => {
      host.dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 10 }));
      host.dispatchEvent(pointerEvent('pointermove', { clientX: 35, clientY: 30 }));
      host.dispatchEvent(pointerEvent('pointerup', { clientX: 35, clientY: 30 }));
    });
    expect(resetBtn().textContent).toBe('125%');
    const transformBeforeTheme = stage.style.transform;
    const rendersBeforeTheme = renderMock.mock.calls.length;

    // Flip theme on <html>: MutationObserver triggers re-render, viewport must stay untouched.
    await act(async () => {
      document.documentElement.setAttribute('data-theme', 'dark');
      await Promise.resolve();
    });
    await flush();
    expect(renderMock.mock.calls.length).toBeGreaterThan(rendersBeforeTheme);
    expect(stage.style.transform).toBe(transformBeforeTheme);
    expect(resetBtn().textContent).toBe('125%');

    // Change diagram source (as when navigating between pages on a reused slot): viewport resets to 100%.
    await rerender({ code: 'flowchart LR\n  X --> Y' });
    expect(container.querySelector('svg')?.getAttribute('data-code')).toBe('flowchart LR\n  X --> Y');
    expect(resetBtn().textContent).toBe('100%');
    expect(stage.style.transform).toMatch(/^translate\(0px(, 0px)?\) scale\(1\)$/);
  });

  it('renders plain SVG without toolbar or zoom host when interactive is false', async () => {
    const { container } = await mountBlock({ code: 'flowchart TD\n  A --> B', interactive: false });

    expect(container.querySelector('svg')?.getAttribute('data-code')).toBe('flowchart TD\n  A --> B');
    expect(container.querySelector('[role="toolbar"]')).toBeNull();
    expect(container.querySelector('[data-zoomed]')).toBeNull();
    expect(container.querySelector('button')).toBeNull();
  });

  // 001-AC5, 001-AC7
  it('001-AC5 001-AC7: fullscreen button opens lightbox with a distinct Mermaid id and returns focus on close', async () => {
    const { container } = await mountBlock({ code: 'flowchart TD\n  A --> B' });
    const inlineRenderId = renderMock.mock.calls.at(-1)![0];

    const fullscreenBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Open full screen"]')!;
    expect(fullscreenBtn).not.toBeNull();
    fullscreenBtn.focus();

    await act(async () => {
      fullscreenBtn.click();
    });
    await flush();

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.parentElement).toBe(document.body);
    const lightboxRenderId = renderMock.mock.calls.at(-1)![0];
    expect(lightboxRenderId).not.toBe(inlineRenderId);

    const closeBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    await act(async () => {
      closeBtn.click();
    });
    await flush();

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(fullscreenBtn);

    // Re-open, flip the color theme while open (remounting the inline toolbar button), and close: focus still returns.
    await act(async () => {
      fullscreenBtn.click();
    });
    await flush();
    await act(async () => {
      document.documentElement.setAttribute('data-theme', 'dark');
      await Promise.resolve();
    });
    await flush();
    const reopenedClose = document.body.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')!;
    await act(async () => {
      reopenedClose.click();
    });
    await flush();
    const liveFullscreenBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Open full screen"]')!;
    expect(document.activeElement).toBe(liveFullscreenBtn);
  });

  // M1: Toolbar chrome must not hijack inline comment anchoring in reading mode.
  it('M1: excludes MermaidBlock toolbar text (100%) from comment-reading range anchoring', async () => {
    const article = document.createElement('article');
    document.body.appendChild(article);

    const diagramSlot = document.createElement('div');
    article.appendChild(diagramSlot);
    const root = createRoot(diagramSlot);
    activeRoots.push({ root, container: article });

    const paragraph = document.createElement('p');
    paragraph.textContent = 'Budget is 100 EUR.';
    article.appendChild(paragraph);

    await act(async () => {
      root.render(<MermaidBlock code="flowchart TD\n  A --> B" />);
    });
    await flush();

    const markdown = ['```mermaid', 'flowchart TD', '  A --> B', '```', '', 'Budget is 100 EUR.'].join('\n');
    const from = markdown.indexOf('100');
    const to = from + '100'.length;

    const ranges = rangesInRendered(article, markdown, [{ id: 'c1', from, to }]);
    const range = ranges.get('c1');
    expect(range).toBeDefined();
    expect(paragraph.contains(range!.startContainer)).toBe(true);
    expect(range!.toString()).toBe('100');
  });
});
