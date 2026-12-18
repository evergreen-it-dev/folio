export const MERMAID_MIN_SCALE = 0.25;
export const MERMAID_MAX_SCALE = 8;
export const MERMAID_BUTTON_STEP = 1.25;
export const MERMAID_WHEEL_STEP = 0.0015;

const DRAG_THRESHOLD_PX = 4;

export interface MermaidViewport {
  scale: number;
  x: number;
  y: number;
}

export interface MermaidZoomPanOptions {
  /** When true (default), plain wheel keeps scrolling the surrounding document; Ctrl/⌘ + wheel zooms. */
  wheelRequiresModifier?: boolean;
  minScale?: number;
  maxScale?: number;
  /** Prevents default on primary pointerdown (needed inside CodeMirror to avoid moving the caret into a replaced block). Defaults to true. */
  preventPointerDownDefault?: boolean;
  onChange?: (viewport: MermaidViewport) => void;
}

export interface MermaidZoomPanController {
  zoomBy(factor: number): void;
  zoomTo(scale: number): void;
  reset(): void;
  getViewport(): MermaidViewport;
  destroy(): void;
}

interface PanState {
  pointerId: number;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
  dragged: boolean;
}

/**
 * Wires zoom (wheel + programmatic controls) and pointer-drag panning onto a
 * rendered diagram. `stage` receives the CSS transform while `host` stays the
 * fixed clipping viewport it moves inside.
 */
export function attachMermaidZoomPan(
  host: HTMLElement,
  stage: HTMLElement,
  options: MermaidZoomPanOptions = {},
): MermaidZoomPanController {
  const wheelRequiresModifier = options.wheelRequiresModifier ?? true;
  const minScale = options.minScale ?? MERMAID_MIN_SCALE;
  const maxScale = options.maxScale ?? MERMAID_MAX_SCALE;
  const preventPointerDownDefault = options.preventPointerDownDefault ?? true;
  const onChange = options.onChange;

  const win = host.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null);
  const viewport: MermaidViewport = { scale: 1, x: 0, y: 0 };
  let panning: PanState | null = null;
  let windowListenersAttached = false;
  let suppressNextClick = false;
  let suppressClickTimer: ReturnType<typeof setTimeout> | null = null;

  const clampScale = (scale: number): number => Math.min(maxScale, Math.max(minScale, scale));

  const clearClickSuppression = () => {
    suppressNextClick = false;
    if (suppressClickTimer !== null) {
      clearTimeout(suppressClickTimer);
      suppressClickTimer = null;
    }
  };

  const apply = (notify = true) => {
    stage.style.transform = `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.scale})`;
    host.dataset.zoomed = viewport.scale === 1 && viewport.x === 0 && viewport.y === 0 ? 'no' : 'yes';
    if (notify) onChange?.({ ...viewport });
  };

  const zoomAt = (nextScale: number, originX: number, originY: number) => {
    const scale = clampScale(nextScale);
    if (scale === viewport.scale) return;
    // Keep the diagram point under (originX, originY) fixed across the scale change.
    const ratio = scale / viewport.scale;
    viewport.x = originX - (originX - viewport.x) * ratio;
    viewport.y = originY - (originY - viewport.y) * ratio;
    viewport.scale = scale;
    apply();
  };

  const onWheel = (event: WheelEvent) => {
    if (wheelRequiresModifier && !event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const rect = host.getBoundingClientRect();
    // Normalize line/page wheel deltas (e.g. Firefox DOM_DELTA_LINE) to CSS pixels.
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? (rect.height || 100) : 1;
    const deltaY = event.deltaY * unit;
    zoomAt(
      viewport.scale * Math.exp(-deltaY * MERMAID_WHEEL_STEP),
      event.clientX - rect.left,
      event.clientY - rect.top,
    );
  };

  const releaseCaptureIfHeld = (pointerId: number) => {
    if (typeof host.hasPointerCapture === 'function' && host.hasPointerCapture(pointerId)) {
      host.releasePointerCapture(pointerId);
    }
  };

  const detachWindowPanListeners = () => {
    if (!windowListenersAttached || !win) return;
    windowListenersAttached = false;
    win.removeEventListener('pointerup', endPan);
    win.removeEventListener('pointercancel', endPan);
  };

  const attachWindowPanListeners = () => {
    if (windowListenersAttached || !win) return;
    windowListenersAttached = true;
    win.addEventListener('pointerup', endPan);
    win.addEventListener('pointercancel', endPan);
  };

  const onPointerDown = (event: PointerEvent) => {
    if (panning || event.isPrimary === false) return;
    if (event.button !== 0) return;
    if (event.target instanceof Element && event.target.closest('button')) return;
    clearClickSuppression();
    if (preventPointerDownDefault) event.preventDefault();
    panning = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: viewport.x,
      originY: viewport.y,
      dragged: false,
    };
    // Defer pointer capture until the drag threshold is crossed so plain clicks
    // on links inside the SVG keep their original target; keep window listeners
    // until endPan/destroy so releases outside `host` still clean up if capture
    // is unavailable, throws, or is lost mid-drag.
    attachWindowPanListeners();
  };

  const onPointerMove = (event: PointerEvent) => {
    if (!panning || panning.pointerId !== event.pointerId) return;
    const dx = event.clientX - panning.startX;
    const dy = event.clientY - panning.startY;
    if (!panning.dragged) {
      if (Math.hypot(dx, dy) <= DRAG_THRESHOLD_PX) return;
      panning.dragged = true;
      if (typeof host.setPointerCapture === 'function') {
        try {
          host.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic pointer events in tests or unsupported environments have no active pointer id.
        }
      }
      host.dataset.panning = 'yes';
    }
    viewport.x = panning.originX + dx;
    viewport.y = panning.originY + dy;
    apply();
  };

  const endPan = (event: PointerEvent) => {
    if (!panning || panning.pointerId !== event.pointerId) return;
    const wasDragged = panning.dragged;
    panning = null;
    detachWindowPanListeners();
    delete host.dataset.panning;
    releaseCaptureIfHeld(event.pointerId);
    if (wasDragged) {
      suppressNextClick = true;
      // Clear if the pointer was released outside the host and no click event follows.
      suppressClickTimer = setTimeout(() => {
        suppressNextClick = false;
        suppressClickTimer = null;
      }, 0);
    }
  };

  const onClickCapture = (event: MouseEvent) => {
    if (!suppressNextClick) return;
    clearClickSuppression();
    event.preventDefault();
    event.stopPropagation();
  };

  host.addEventListener('wheel', onWheel, { passive: false });
  host.addEventListener('pointerdown', onPointerDown);
  host.addEventListener('pointermove', onPointerMove);
  host.addEventListener('pointerup', endPan);
  host.addEventListener('pointercancel', endPan);
  host.addEventListener('click', onClickCapture, true);

  apply(false);

  return {
    zoomBy(factor: number) {
      const rect = host.getBoundingClientRect();
      zoomAt(viewport.scale * factor, rect.width / 2, rect.height / 2);
    },
    zoomTo(scale: number) {
      const rect = host.getBoundingClientRect();
      zoomAt(scale, rect.width / 2, rect.height / 2);
    },
    reset() {
      viewport.scale = 1;
      viewport.x = 0;
      viewport.y = 0;
      apply();
    },
    getViewport() {
      return { ...viewport };
    },
    destroy() {
      host.removeEventListener('wheel', onWheel);
      host.removeEventListener('pointerdown', onPointerDown);
      host.removeEventListener('pointermove', onPointerMove);
      host.removeEventListener('pointerup', endPan);
      host.removeEventListener('pointercancel', endPan);
      host.removeEventListener('click', onClickCapture, true);
      detachWindowPanListeners();
      if (panning) {
        releaseCaptureIfHeld(panning.pointerId);
        panning = null;
      }
      delete host.dataset.panning;
      clearClickSuppression();
    },
  };
}
