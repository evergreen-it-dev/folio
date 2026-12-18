// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';

const renderMock = vi.fn(async (id: string, code: string) => ({
  svg: `<svg id="${id}" data-code="${code.replace(/"/g, '&quot;')}"></svg>`,
  bindFunctions: undefined,
}));
const initializeMock = vi.fn();

vi.mock('mermaid', () => ({
  default: {
    initialize: initializeMock,
    render: renderMock,
  },
}));

const { MermaidLightbox } = await import('./MermaidLightbox');
const { MermaidBlock } = await import('./MermaidBlock');

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await i18next.changeLanguage('en');
});

const activeRoots: Array<{ root: Root; container: HTMLElement }> = [];

beforeEach(() => {
  renderMock.mockClear();
  document.documentElement.setAttribute('data-theme', 'light');
  document.body.style.overflow = '';
});

afterEach(() => {
  for (const { root, container } of activeRoots.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  document.documentElement.removeAttribute('data-theme');
  document.body.style.overflow = '';
  vi.restoreAllMocks();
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

async function mountLightbox(props: { code: string; onClose: () => void; returnFocusTo?: HTMLElement | null }) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  activeRoots.push({ root, container });
  await act(async () => {
    root.render(<MermaidLightbox {...props} />);
  });
  await flush();
  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      const idx = activeRoots.findIndex((entry) => entry.root === root);
      if (idx !== -1) activeRoots.splice(idx, 1);
      container.remove();
    },
  };
}

describe('MermaidLightbox', () => {
  // 001-AC5
  it('001-AC5: portals onto document.body, adapts surface to light/dark theme live, and uses a distinct render id from MermaidBlock', async () => {
    const { container } = await mountLightbox({ code: 'flowchart TD\n  A --> B', onClose: vi.fn() });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.parentElement).toBe(document.body);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(dialog.getAttribute('aria-modal')).toBe('true');

    const surface = dialog.querySelector<HTMLElement>('[data-theme-surface]')!;
    expect(surface.getAttribute('data-theme-surface')).toBe('light');
    expect(surface.className).toContain('bg-white');

    // Live theme switch updates the surface contrast to dark.
    await act(async () => {
      document.documentElement.setAttribute('data-theme', 'dark');
      await Promise.resolve();
    });
    await flush();
    expect(surface.getAttribute('data-theme-surface')).toBe('dark');
    expect(surface.className).toContain('bg-neutral-900');

    // Opening a lightbox from MermaidBlock must render with a distinct SVG id.
    renderMock.mockClear();
    const blockContainer = document.createElement('div');
    document.body.appendChild(blockContainer);
    const blockRoot = createRoot(blockContainer);
    activeRoots.push({ root: blockRoot, container: blockContainer });
    await act(async () => {
      blockRoot.render(<MermaidBlock code="flowchart TD\n  A --> B" />);
    });
    await flush();
    const inlineId = renderMock.mock.calls.at(-1)![0];

    const fullscreenBtn = blockContainer.querySelector<HTMLButtonElement>('button[aria-label="Open full screen"]')!;
    await act(async () => {
      fullscreenBtn.click();
    });
    await flush();
    const lightboxId = renderMock.mock.calls.at(-1)![0];
    expect(lightboxId).not.toBe(inlineId);
  });

  // 001-AC6
  it('001-AC6: supports direct wheel zoom, drag pan with touch-none, and toolbar actions', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const onClose = vi.fn();

    await mountLightbox({ code: 'flowchart TD\n  A --> B', onClose });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const host = dialog.querySelector<HTMLElement>('[data-zoomed]')!;
    const stage = host.querySelector<HTMLElement>('[style*="transform"]')!;
    const zoomOutBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Zoom out"]')!;
    const resetBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Fit the diagram"]')!;
    const zoomInBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!;
    const copyBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Copy diagram source"]')!;
    const closeBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;

    expect(host.className).toContain('touch-none');
    expect(resetBtn.textContent).toBe('100%');

    // Direct wheel without Ctrl/Meta zooms and prevents default.
    const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -200 });
    act(() => {
      host.dispatchEvent(wheel);
    });
    expect(wheel.defaultPrevented).toBe(true);
    expect(resetBtn.textContent).not.toBe('100%');

    // Reset button restores 100%.
    act(() => resetBtn.click());
    expect(resetBtn.textContent).toBe('100%');
    expect(stage.style.transform).toMatch(/^translate\(0px(, 0px)?\) scale\(1\)$/);

    // Zoom in and zoom out buttons step the scale.
    act(() => zoomInBtn.click());
    expect(resetBtn.textContent).toBe('125%');
    act(() => zoomOutBtn.click());
    expect(resetBtn.textContent).toBe('100%');

    // Drag pan translates the stage.
    act(() => {
      host.dispatchEvent(pointerEvent('pointerdown', { clientX: 10, clientY: 15 }));
      host.dispatchEvent(pointerEvent('pointermove', { clientX: 55, clientY: 45 }));
      host.dispatchEvent(pointerEvent('pointerup', { clientX: 55, clientY: 45 }));
    });
    expect(stage.style.transform).toBe('translate(45px, 30px) scale(1)');

    // Copy source writes code to clipboard and toggles aria-label.
    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith('flowchart TD\n  A --> B');
    expect(copyBtn.getAttribute('aria-label')).toBe('Copied');

    // Close button invokes onClose.
    act(() => closeBtn.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // 001-AC7
  it('001-AC7: handles keyboard shortcuts, backdrop click vs drag-out, focus restoration, and body overflow restoration', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Trigger';
    document.body.appendChild(trigger);
    trigger.focus();

    document.body.style.overflow = 'clip';
    const onClose = vi.fn();
    const { unmount } = await mountLightbox({
      code: 'flowchart TD\n  A --> B',
      onClose,
      returnFocusTo: trigger,
    });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const host = dialog.querySelector<HTMLElement>('[data-zoomed]')!;
    const resetBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Fit the diagram"]')!;
    const closeBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;

    // Body scroll is locked and focus moved into the modal.
    expect(document.body.style.overflow).toBe('hidden');
    expect(document.activeElement).toBe(closeBtn);

    // Keyboard shortcuts: +, =, -, 0; modified chords are ignored.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '+', cancelable: true }));
    });
    expect(resetBtn.textContent).toBe('125%');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '=', cancelable: true }));
    });
    expect(resetBtn.textContent).toBe('156%');

    const ctrlZero = new KeyboardEvent('keydown', { key: '0', ctrlKey: true, cancelable: true });
    act(() => {
      window.dispatchEvent(ctrlZero);
    });
    expect(ctrlZero.defaultPrevented).toBe(false);
    expect(resetBtn.textContent).toBe('156%');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '-', cancelable: true }));
    });
    expect(resetBtn.textContent).toBe('125%');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', cancelable: true }));
    });
    expect(resetBtn.textContent).toBe('100%');

    // Dragging from canvas onto backdrop must NOT close the modal.
    act(() => {
      host.dispatchEvent(pointerEvent('pointerdown', { clientX: 50, clientY: 50 }));
      host.dispatchEvent(pointerEvent('pointermove', { clientX: 100, clientY: 100 }));
      dialog.dispatchEvent(pointerEvent('pointerup', { clientX: 100, clientY: 100 }));
      dialog.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    // Direct click on backdrop closes the modal.
    act(() => {
      dialog.dispatchEvent(pointerEvent('pointerdown', { clientX: 5, clientY: 5 }));
      dialog.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Escape closes the modal and prevents default.
    const esc = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    act(() => {
      window.dispatchEvent(esc);
    });
    expect(esc.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(2);

    // Unmounting restores previous body overflow and returns focus to trigger.
    unmount();
    expect(document.body.style.overflow).toBe('clip');
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  // H1: SVG container must carry w-full inside flex stage so width="100%" Mermaid SVGs do not collapse to 300px.
  it('H1: keeps w-full on the direct SVG container inside the flex stage', async () => {
    await mountLightbox({ code: 'flowchart TD\n  A --> B', onClose: vi.fn() });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const svg = dialog.querySelector('svg[data-code]')!;
    expect(svg).not.toBeNull();
    expect(svg.parentElement?.className.split(/\s+/)).toContain('w-full');
  });

  // M2: Ref-counted body scroll lock and non-stealing focus restore across overlapping lightboxes.
  it('M2: ref-counts body overflow across overlapping lightboxes and does not steal focus from an active second modal', async () => {
    const triggerA = document.createElement('button');
    triggerA.textContent = 'Trigger A';
    const triggerB = document.createElement('button');
    triggerB.textContent = 'Trigger B';
    document.body.append(triggerA, triggerB);

    document.body.style.overflow = 'auto';

    const first = await mountLightbox({
      code: 'flowchart TD\n  A --> B',
      onClose: vi.fn(),
      returnFocusTo: triggerA,
    });
    expect(document.body.style.overflow).toBe('hidden');

    const second = await mountLightbox({
      code: 'flowchart LR\n  C --> D',
      onClose: vi.fn(),
      returnFocusTo: triggerB,
    });
    const dialogs = document.body.querySelectorAll<HTMLElement>('[role="dialog"]');
    expect(dialogs).toHaveLength(2);
    const secondCloseBtn = dialogs[1].querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    expect(document.activeElement).toBe(secondCloseBtn);

    // Unmounting the first lightbox while the second is still open keeps body locked and preserves second's focus.
    first.unmount();
    expect(document.body.style.overflow).toBe('hidden');
    expect(document.activeElement).toBe(secondCloseBtn);

    // Unmounting the second lightbox restores the original body overflow and returns focus to triggerB.
    second.unmount();
    expect(document.body.style.overflow).toBe('auto');
    expect(document.activeElement).toBe(triggerB);

    triggerA.remove();
    triggerB.remove();
  });

  // M3: Keyboard focus trap (Tab/Shift+Tab) and stopPropagation on zoom keys (+/-/0).
  it('M3: traps Tab/Shift+Tab inside the dialog and stops propagation of +, -, and 0 keys', async () => {
    await mountLightbox({ code: 'flowchart TD\n  A --> B', onClose: vi.fn() });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
    const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('button')];
    const firstBtn = buttons[0];
    const lastBtn = buttons[buttons.length - 1];

    // Close button (last) is focused on mount; Tab wraps around to Zoom out (first).
    expect(document.activeElement).toBe(lastBtn);
    const tabForward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => {
      lastBtn.dispatchEvent(tabForward);
    });
    expect(tabForward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(firstBtn);

    // Shift+Tab on first button wraps back to Close (last).
    const tabBackward = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    act(() => {
      firstBtn.dispatchEvent(tabBackward);
    });
    expect(tabBackward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(lastBtn);

    // Zoom shortcuts (+, =, -, _, 0) must not bubble to document/window listeners.
    const docBubbleSpy = vi.fn();
    const winBubbleSpy = vi.fn();
    document.addEventListener('keydown', docBubbleSpy);
    window.addEventListener('keydown', winBubbleSpy);
    try {
      for (const key of ['+', '=', '-', '_', '0']) {
        act(() => {
          lastBtn.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        });
      }
      expect(docBubbleSpy).not.toHaveBeenCalled();
      expect(winBubbleSpy).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', docBubbleSpy);
      window.removeEventListener('keydown', winBubbleSpy);
    }
  });
});
