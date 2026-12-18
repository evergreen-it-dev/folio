// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachMermaidZoomPan,
  MERMAID_BUTTON_STEP,
  MERMAID_MAX_SCALE,
  MERMAID_MIN_SCALE,
  type MermaidViewport,
} from './mermaidZoomPan';

function pointerEvent(
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  init: { button?: number; clientX?: number; clientY?: number; pointerId?: number; isPrimary?: boolean } = {},
): PointerEvent {
  const { button = 0, clientX = 0, clientY = 0, pointerId = 1, isPrimary } = init;
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button, clientX, clientY });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  if (isPrimary !== undefined) {
    Object.defineProperty(event, 'isPrimary', { value: isPrimary });
  }
  return event as unknown as PointerEvent;
}

function makeHostStage(rect = { left: 100, top: 50, width: 400, height: 200 }) {
  const host = document.createElement('div');
  const stage = document.createElement('div');
  host.appendChild(stage);
  document.body.appendChild(host);
  vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    width: rect.width,
    height: rect.height,
    toJSON: () => ({}),
  });
  return { host, stage };
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('attachMermaidZoomPan', () => {
  // 001-AC1
  it('001-AC1: pans via pointer drag, toggles data-panning/data-zoomed, suppresses post-drag click, and ignores secondary buttons', () => {
    const { host, stage } = makeHostStage();
    const onChange = vi.fn<(vp: MermaidViewport) => void>();
    const ctrl = attachMermaidZoomPan(host, stage, { onChange });

    expect(host.dataset.zoomed).toBe('no');
    expect(stage.style.transform).toMatch(/^translate\(0px(, 0px)?\) scale\(1\)$/);

    // Secondary button does not start panning.
    const rightDown = pointerEvent('pointerdown', { button: 2, clientX: 10, clientY: 10 });
    host.dispatchEvent(rightDown);
    expect(host.dataset.panning).toBeUndefined();
    expect(rightDown.defaultPrevented).toBe(false);

    // Primary pointerdown prevents default (caret guard for CodeMirror) without entering panning yet.
    const down = pointerEvent('pointerdown', { button: 0, clientX: 120, clientY: 80, pointerId: 7 });
    host.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(host.dataset.panning).toBeUndefined();

    // Moving past the 4px threshold activates panning and updates viewport.
    host.dispatchEvent(pointerEvent('pointermove', { clientX: 150, clientY: 100, pointerId: 7 }));
    expect(host.dataset.panning).toBe('yes');
    expect(stage.style.transform).toBe('translate(30px, 20px) scale(1)');
    expect(host.dataset.zoomed).toBe('yes');
    expect(ctrl.getViewport()).toEqual({ scale: 1, x: 30, y: 20 });
    expect(onChange).toHaveBeenLastCalledWith({ scale: 1, x: 30, y: 20 });

    host.dispatchEvent(pointerEvent('pointerup', { clientX: 150, clientY: 100, pointerId: 7 }));
    expect(host.dataset.panning).toBeUndefined();

    // Drag > 4px suppresses the immediate click that browsers synthesize after pointerup.
    const childLink = document.createElement('a');
    stage.appendChild(childLink);
    const childClickListener = vi.fn();
    childLink.addEventListener('click', childClickListener);
    const postDragClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    childLink.dispatchEvent(postDragClick);
    expect(postDragClick.defaultPrevented).toBe(true);
    expect(childClickListener).not.toHaveBeenCalled();

    // A short press (<= 4px movement) lets the click through normally.
    host.dispatchEvent(pointerEvent('pointerdown', { button: 0, clientX: 120, clientY: 80, pointerId: 8 }));
    host.dispatchEvent(pointerEvent('pointermove', { clientX: 122, clientY: 81, pointerId: 8 }));
    host.dispatchEvent(pointerEvent('pointerup', { clientX: 122, clientY: 81, pointerId: 8 }));
    const plainClick = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    childLink.dispatchEvent(plainClick);
    expect(plainClick.defaultPrevented).toBe(false);
    expect(childClickListener).toHaveBeenCalledTimes(1);

    ctrl.destroy();
  });

  // 001-AC1 (H1 + M1)
  it('001-AC1: defers pointer capture and viewport updates until movement exceeds 4px, and cleans up early window release', () => {
    const { host, stage } = makeHostStage();
    const onChange = vi.fn<(vp: MermaidViewport) => void>();
    const setCapture = vi.fn();
    let captured: number | null = null;
    host.setPointerCapture = (id: number) => {
      setCapture(id);
      captured = id;
    };
    host.hasPointerCapture = (id: number) => captured === id;
    host.releasePointerCapture = (id: number) => {
      if (captured === id) captured = null;
    };

    const ctrl = attachMermaidZoomPan(host, stage, { onChange });

    // Micro-movement <= 4px must not capture, must not pan, and must keep zoomed="no".
    host.dispatchEvent(pointerEvent('pointerdown', { button: 0, clientX: 100, clientY: 100, pointerId: 1 }));
    expect(setCapture).not.toHaveBeenCalled();
    expect(host.dataset.panning).toBeUndefined();

    host.dispatchEvent(pointerEvent('pointermove', { clientX: 103, clientY: 102, pointerId: 1 }));
    expect(setCapture).not.toHaveBeenCalled();
    expect(host.dataset.panning).toBeUndefined();
    expect(host.dataset.zoomed).toBe('no');
    expect(ctrl.getViewport()).toEqual({ scale: 1, x: 0, y: 0 });
    expect(onChange).not.toHaveBeenCalled();

    // Pointer released on window outside host before crossing threshold cleans up panning state.
    window.dispatchEvent(pointerEvent('pointerup', { clientX: 103, clientY: 102, pointerId: 1 }));
    host.dispatchEvent(pointerEvent('pointermove', { clientX: 200, clientY: 200, pointerId: 1 }));
    expect(ctrl.getViewport()).toEqual({ scale: 1, x: 0, y: 0 });
    expect(setCapture).not.toHaveBeenCalled();

    // Same for pointercancel on window before crossing threshold.
    host.dispatchEvent(pointerEvent('pointerdown', { button: 0, clientX: 100, clientY: 100, pointerId: 2 }));
    window.dispatchEvent(pointerEvent('pointercancel', { clientX: 101, clientY: 101, pointerId: 2 }));
    host.dispatchEvent(pointerEvent('pointermove', { clientX: 200, clientY: 200, pointerId: 2 }));
    expect(ctrl.getViewport()).toEqual({ scale: 1, x: 0, y: 0 });

    // Crossing the 4px threshold captures the pointer and begins panning.
    host.dispatchEvent(pointerEvent('pointerdown', { button: 0, clientX: 100, clientY: 100, pointerId: 3 }));
    host.dispatchEvent(pointerEvent('pointermove', { clientX: 110, clientY: 100, pointerId: 3 }));
    expect(setCapture).toHaveBeenCalledTimes(1);
    expect(setCapture).toHaveBeenCalledWith(3);
    expect(host.dataset.panning).toBe('yes');
    expect(ctrl.getViewport()).toEqual({ scale: 1, x: 10, y: 0 });

    host.dispatchEvent(pointerEvent('pointerup', { clientX: 110, clientY: 100, pointerId: 3 }));
    expect(captured).toBeNull();
    expect(host.dataset.panning).toBeUndefined();

    // If setPointerCapture throws or is unavailable, releasing outside host on window still ends panning.
    host.setPointerCapture = () => {
      throw new Error('NotFoundError');
    };
    host.dispatchEvent(pointerEvent('pointerdown', { button: 0, clientX: 100, clientY: 100, pointerId: 4 }));
    host.dispatchEvent(pointerEvent('pointermove', { clientX: 120, clientY: 100, pointerId: 4 }));
    expect(host.dataset.panning).toBe('yes');
    window.dispatchEvent(pointerEvent('pointerup', { clientX: 120, clientY: 100, pointerId: 4 }));
    expect(host.dataset.panning).toBeUndefined();
    const afterRelease = ctrl.getViewport();
    host.dispatchEvent(pointerEvent('pointermove', { clientX: 200, clientY: 200, pointerId: 4 }));
    expect(ctrl.getViewport()).toEqual(afterRelease);

    ctrl.destroy();
  });

  // 001-AC1 (M2)
  it('001-AC1: ignores secondary pointers and concurrent pointerdown while a drag is active', () => {
    const { host, stage } = makeHostStage();
    const released: number[] = [];
    let captured: number | null = null;
    host.setPointerCapture = (id: number) => {
      captured = id;
    };
    host.hasPointerCapture = (id: number) => captured === id;
    host.releasePointerCapture = (id: number) => {
      released.push(id);
      if (captured === id) captured = null;
    };

    const ctrl = attachMermaidZoomPan(host, stage);

    // Non-primary pointerdown is ignored even when idle.
    host.dispatchEvent(pointerEvent('pointerdown', { button: 0, clientX: 10, clientY: 10, pointerId: 9, isPrimary: false }));
    host.dispatchEvent(pointerEvent('pointermove', { clientX: 50, clientY: 50, pointerId: 9, isPrimary: false }));
    expect(ctrl.getViewport()).toEqual({ scale: 1, x: 0, y: 0 });

    // Start dragging with pointer 1, then receive a concurrent pointer 2 down.
    host.dispatchEvent(pointerEvent('pointerdown', { button: 0, clientX: 100, clientY: 100, pointerId: 1 }));
    host.dispatchEvent(pointerEvent('pointermove', { clientX: 120, clientY: 110, pointerId: 1 }));
    expect(captured).toBe(1);
    expect(host.dataset.panning).toBe('yes');

    host.dispatchEvent(pointerEvent('pointerdown', { button: 0, clientX: 200, clientY: 200, pointerId: 2 }));
    host.dispatchEvent(pointerEvent('pointermove', { clientX: 250, clientY: 250, pointerId: 2 }));
    expect(captured).toBe(1);
    expect(ctrl.getViewport()).toEqual({ scale: 1, x: 20, y: 10 });

    host.dispatchEvent(pointerEvent('pointerup', { clientX: 120, clientY: 110, pointerId: 1 }));
    expect(released).toEqual([1]);
    expect(captured).toBeNull();
    expect(host.dataset.panning).toBeUndefined();

    ctrl.destroy();
  });

  // 001-AC2
  it('001-AC2: zooms around cursor on Ctrl/Meta+wheel, clamps to bounds, and ignores plain wheel by default', () => {
    const { host, stage } = makeHostStage({ left: 100, top: 50, width: 400, height: 200 });
    const ctrl = attachMermaidZoomPan(host, stage);

    // Plain wheel is left to page scrolling.
    const plain = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -200, clientX: 200, clientY: 100 });
    host.dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(false);
    expect(ctrl.getViewport()).toEqual({ scale: 1, x: 0, y: 0 });

    // Ctrl+wheel zooms around the cursor (originX = 100, originY = 50).
    const ctrlWheel = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: -200,
      ctrlKey: true,
      clientX: 200,
      clientY: 100,
    });
    host.dispatchEvent(ctrlWheel);
    expect(ctrlWheel.defaultPrevented).toBe(true);
    const afterCtrl = ctrl.getViewport();
    expect(afterCtrl.scale).toBeGreaterThan(1);
    // Point (100, 50) in diagram space must still map to (100, 50) in host space.
    expect(afterCtrl.x + 100 * afterCtrl.scale).toBeCloseTo(100, 6);
    expect(afterCtrl.y + 50 * afterCtrl.scale).toBeCloseTo(50, 6);

    // Meta+wheel (macOS ⌘) also zooms and clamps at MERMAID_MAX_SCALE.
    const hugeZoomIn = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: -50000,
      metaKey: true,
      clientX: 200,
      clientY: 100,
    });
    host.dispatchEvent(hugeZoomIn);
    expect(hugeZoomIn.defaultPrevented).toBe(true);
    expect(ctrl.getViewport().scale).toBe(MERMAID_MAX_SCALE);

    // Clamps at MERMAID_MIN_SCALE when zooming out past the floor.
    const hugeZoomOut = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: 50000,
      ctrlKey: true,
      clientX: 200,
      clientY: 100,
    });
    host.dispatchEvent(hugeZoomOut);
    expect(ctrl.getViewport().scale).toBe(MERMAID_MIN_SCALE);

    ctrl.destroy();
  });

  // 001-AC2 (M3)
  it('001-AC2: normalizes DOM_DELTA_LINE and DOM_DELTA_PAGE wheel events to visible zoom steps', () => {
    const { host, stage } = makeHostStage({ left: 0, top: 0, width: 400, height: 200 });
    const ctrl = attachMermaidZoomPan(host, stage);

    const lineWheel = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: -3,
      deltaMode: 1,
      ctrlKey: true,
      clientX: 200,
      clientY: 100,
    });
    host.dispatchEvent(lineWheel);
    expect(ctrl.getViewport().scale).toBeGreaterThan(1.05);

    ctrl.reset();
    const pageWheel = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaY: -1,
      deltaMode: 2,
      ctrlKey: true,
      clientX: 200,
      clientY: 100,
    });
    host.dispatchEvent(pageWheel);
    expect(ctrl.getViewport().scale).toBeGreaterThan(1.05);

    ctrl.destroy();
  });

  // 001-AC2 (fullscreen / modal mode option)
  it('001-AC2: zooms on plain wheel when wheelRequiresModifier is false', () => {
    const { host, stage } = makeHostStage();
    const ctrl = attachMermaidZoomPan(host, stage, { wheelRequiresModifier: false });

    const plain = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -200, clientX: 200, clientY: 100 });
    host.dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(true);
    expect(ctrl.getViewport().scale).toBeGreaterThan(1);

    ctrl.destroy();
  });

  // 001-AC3
  it('001-AC3: supports zoomBy, zoomTo, reset, and cleanly detaches listeners on destroy', () => {
    const { host, stage } = makeHostStage({ left: 0, top: 0, width: 400, height: 200 });
    const released: number[] = [];
    let captured: number | null = null;
    host.setPointerCapture = (id: number) => {
      captured = id;
    };
    host.hasPointerCapture = (id: number) => captured === id;
    host.releasePointerCapture = (id: number) => {
      released.push(id);
      if (captured === id) captured = null;
    };

    const ctrl = attachMermaidZoomPan(host, stage);

    ctrl.zoomBy(MERMAID_BUTTON_STEP);
    expect(ctrl.getViewport().scale).toBeCloseTo(1.25, 6);
    expect(host.dataset.zoomed).toBe('yes');

    ctrl.zoomTo(2);
    expect(ctrl.getViewport().scale).toBe(2);
    expect(stage.style.transform).toContain('scale(2)');

    ctrl.reset();
    expect(ctrl.getViewport()).toEqual({ scale: 1, x: 0, y: 0 });
    expect(stage.style.transform).toMatch(/^translate\(0px(, 0px)?\) scale\(1\)$/);
    expect(host.dataset.zoomed).toBe('no');

    // Start a real drag (> 4px) then destroy mid-drag: capture is released, data-panning cleared, and listeners removed.
    host.dispatchEvent(pointerEvent('pointerdown', { button: 0, clientX: 50, clientY: 50, pointerId: 42 }));
    host.dispatchEvent(pointerEvent('pointermove', { clientX: 70, clientY: 50, pointerId: 42 }));
    expect(host.dataset.panning).toBe('yes');

    ctrl.destroy();
    expect(host.dataset.panning).toBeUndefined();
    expect(released).toEqual([42]);

    const afterDestroyWheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -200, ctrlKey: true });
    host.dispatchEvent(afterDestroyWheel);
    expect(afterDestroyWheel.defaultPrevented).toBe(false);
    expect(stage.style.transform).toMatch(/^translate\(20px(, 0px)?\) scale\(1\)$/);

    host.dispatchEvent(pointerEvent('pointerdown', { button: 0, clientX: 10, clientY: 10, pointerId: 43 }));
    host.dispatchEvent(pointerEvent('pointermove', { clientX: 100, clientY: 100, pointerId: 43 }));
    expect(host.dataset.panning).toBeUndefined();
    expect(stage.style.transform).toMatch(/^translate\(20px(, 0px)?\) scale\(1\)$/);
  });
});
