import { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Check, Copy, X, ZoomIn, ZoomOut } from 'lucide-react';
import { useColorScheme } from './colorScheme';
import {
  attachMermaidZoomPan,
  MERMAID_BUTTON_STEP,
  type MermaidViewport,
  type MermaidZoomPanController,
} from './mermaidZoomPan';
import { useMermaidSvg } from './useMermaidSvg';
import './i18n/register';

export interface MermaidLightboxProps {
  code: string;
  onClose: () => void;
  /** Element (or ref) to return focus to when closed; defaults to the active element on mount. */
  returnFocusTo?: HTMLElement | RefObject<HTMLElement | null> | null;
}

function resolveFocusTarget(target: HTMLElement | RefObject<HTMLElement | null> | null | undefined): HTMLElement | null {
  if (!target) return null;
  if (typeof HTMLElement !== 'undefined' && target instanceof HTMLElement) return target;
  return 'current' in target ? target.current : null;
}

const DEFAULT_VIEWPORT: MermaidViewport = { scale: 1, x: 0, y: 0 };

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

let bodyOverflowLocks = 0;
let savedBodyOverflow: string | null = null;

/** Ref-counted body scroll lock so overlapping or rapidly re-opened lightboxes restore the original value only once the last closes. */
function acquireBodyOverflowLock(): () => void {
  if (bodyOverflowLocks === 0) {
    savedBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  bodyOverflowLocks += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    bodyOverflowLocks = Math.max(0, bodyOverflowLocks - 1);
    if (bodyOverflowLocks === 0) {
      document.body.style.overflow = savedBodyOverflow ?? '';
      savedBodyOverflow = null;
    }
  };
}

function isVisibleFocusable(el: HTMLElement): boolean {
  if (el.closest('[hidden], [aria-hidden="true"]')) return false;
  const style = window.getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

/**
 * Fullscreen modal viewer for a Mermaid diagram. Renders its own SVG instance
 * via a portal on document.body with direct wheel zoom, drag pan, theme-aware
 * canvas contrast, keyboard shortcuts, and focus/scroll restoration.
 */
export function MermaidLightbox({ code, onClose, returnFocusTo }: MermaidLightboxProps) {
  const { t } = useTranslation('diagrams');
  const scheme = useColorScheme();
  const { containerRef, status, errorMessage } = useMermaidSvg(code);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<MermaidZoomPanController | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const backdropPointerDownRef = useRef(false);
  const prevCodeRef = useRef(code);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const returnFocusRef = useRef(returnFocusTo);
  returnFocusRef.current = returnFocusTo;

  const [copied, setCopied] = useState(false);
  const [viewport, setViewport] = useState<MermaidViewport>(DEFAULT_VIEWPORT);

  const isError = status === 'error';
  const isDark = scheme === 'dark';

  // Lock body scroll (ref-counted) and move focus into the dialog; restore both on unmount.
  useEffect(() => {
    const ownDialog = dialogRef.current;
    const fallbackFocusTarget = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const releaseOverflow = acquireBodyOverflowLock();
    closeBtnRef.current?.focus();

    return () => {
      releaseOverflow();
      // Never steal focus back if another modal dialog is currently active; resolve the ref at
      // unmount time so a trigger remounted on theme change still receives focus.
      const activeModal = document.activeElement?.closest('[role="dialog"][aria-modal="true"]');
      const focusTarget = resolveFocusTarget(returnFocusRef.current) ?? fallbackFocusTarget;
      if (focusTarget && focusTarget.isConnected && (!activeModal || activeModal === ownDialog)) {
        focusTarget.focus();
      }
    };
  }, []);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  // Attach zoom/pan with direct wheel zoom (no Ctrl/Cmd required inside the modal).
  useEffect(() => {
    if (isError) {
      setViewport(DEFAULT_VIEWPORT);
      return;
    }
    const host = hostRef.current;
    const stage = stageRef.current;
    if (!host || !stage) return;

    const controller = attachMermaidZoomPan(host, stage, {
      wheelRequiresModifier: false,
      onChange: setViewport,
    });
    controllerRef.current = controller;
    return () => {
      controller.destroy();
      controllerRef.current = null;
    };
  }, [isError]);

  useEffect(() => {
    if (prevCodeRef.current === code) return;
    prevCodeRef.current = code;
    if (controllerRef.current) {
      controllerRef.current.reset();
    } else {
      setViewport(DEFAULT_VIEWPORT);
    }
  }, [code]);

  // Capture phase so Escape, Tab trapping, and zoom shortcuts stay inside the modal.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const dialog = dialogRef.current;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const activeModal = active?.closest('[role="dialog"][aria-modal="true"]');
      if (dialog && activeModal && activeModal !== dialog) return;

      if (event.key === 'Tab') {
        if (!dialog) return;
        const items = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(isVisibleFocusable);
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (!event.shiftKey && (active === last || !active || !dialog.contains(active))) {
          event.preventDefault();
          event.stopPropagation();
          first.focus();
        } else if (event.shiftKey && (active === first || active === dialog || !active || !dialog.contains(active))) {
          event.preventDefault();
          event.stopPropagation();
          last.focus();
        }
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault();
        event.stopPropagation();
        controllerRef.current?.zoomBy(MERMAID_BUTTON_STEP);
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault();
        event.stopPropagation();
        controllerRef.current?.zoomBy(1 / MERMAID_BUTTON_STEP);
      } else if (event.key === '0') {
        event.preventDefault();
        event.stopPropagation();
        controllerRef.current?.reset();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1500);
    } catch {
      // Clipboard API unavailable/denied — non-critical, ignore silently.
    }
  }

  if (typeof document === 'undefined') return null;

  const surfaceClasses = isDark
    ? 'bg-neutral-900 border-neutral-700 text-neutral-100'
    : 'bg-white border-neutral-200 text-neutral-900';
  const btnHoverClasses = isDark ? 'hover:bg-neutral-800' : 'hover:bg-neutral-200/70';
  const dividerClasses = isDark ? 'bg-neutral-700' : 'bg-neutral-300';

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={t('mermaid.viewerAria')}
      tabIndex={-1}
      onPointerDown={(event) => {
        backdropPointerDownRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        const startedOnBackdrop = backdropPointerDownRef.current;
        backdropPointerDownRef.current = false;
        if (event.target === event.currentTarget && startedOnBackdrop) {
          onCloseRef.current();
        }
      }}
      className="fixed inset-0 z-[2000] flex flex-col gap-2 bg-black/80 p-3 sm:p-5"
    >
      <div
        role="toolbar"
        aria-label={t('mermaid.toolbarAria')}
        className={`flex items-center gap-0.5 self-end rounded-lg border p-1 text-xs shadow-sm ${surfaceClasses}`}
      >
        <button
          type="button"
          disabled={isError}
          onClick={() => controllerRef.current?.zoomBy(1 / MERMAID_BUTTON_STEP)}
          aria-label={t('mermaid.zoomOut')}
          title={t('mermaid.zoomOut')}
          className={`flex h-7 w-7 items-center justify-center rounded disabled:opacity-40 ${btnHoverClasses}`}
        >
          <ZoomOut size={15} />
        </button>
        <button
          type="button"
          disabled={isError}
          onClick={() => controllerRef.current?.reset()}
          aria-label={t('mermaid.zoomReset')}
          title={t('mermaid.zoomReset')}
          className={`min-w-[3.25rem] rounded px-1.5 py-1 font-mono text-xs tabular-nums disabled:opacity-40 ${btnHoverClasses}`}
        >
          {Math.round(viewport.scale * 100)}%
        </button>
        <button
          type="button"
          disabled={isError}
          onClick={() => controllerRef.current?.zoomBy(MERMAID_BUTTON_STEP)}
          aria-label={t('mermaid.zoomIn')}
          title={t('mermaid.zoomIn')}
          className={`flex h-7 w-7 items-center justify-center rounded disabled:opacity-40 ${btnHoverClasses}`}
        >
          <ZoomIn size={15} />
        </button>
        <span aria-hidden="true" className={`mx-0.5 h-4 w-px ${dividerClasses}`} />
        <button
          type="button"
          onClick={handleCopy}
          aria-label={copied ? t('mermaid.copied') : t('mermaid.copySource')}
          title={copied ? t('mermaid.copied') : t('mermaid.copySource')}
          className={`flex h-7 w-7 items-center justify-center rounded ${btnHoverClasses}`}
        >
          {copied ? <Check size={15} /> : <Copy size={15} />}
        </button>
        <span aria-hidden="true" className={`mx-0.5 h-4 w-px ${dividerClasses}`} />
        <button
          ref={closeBtnRef}
          type="button"
          onClick={() => onCloseRef.current()}
          aria-label={t('mermaid.close')}
          title={t('mermaid.close')}
          className={`flex h-7 w-7 items-center justify-center rounded ${btnHoverClasses}`}
        >
          <X size={15} />
        </button>
      </div>

      {isError ? (
        <div
          data-theme-surface={scheme}
          className={`flex-1 overflow-auto rounded-lg border p-4 text-sm ${
            isDark ? 'border-red-900/60 bg-neutral-900 text-red-200' : 'border-red-300 bg-red-50 text-red-900'
          }`}
        >
          <div className="mb-1.5 font-medium">{t('mermaid.errorTitle')}</div>
          <p className="mb-2 break-words font-mono text-xs opacity-90">{errorMessage}</p>
          <pre className={`overflow-x-auto rounded p-2 text-xs ${isDark ? 'bg-white/10' : 'bg-black/5'}`}>
            <code>{code}</code>
          </pre>
        </div>
      ) : (
        <div
          ref={hostRef}
          data-theme-surface={scheme}
          className={`relative flex-1 min-h-0 overflow-hidden overscroll-contain cursor-grab select-none touch-none rounded-lg border data-[panning=yes]:cursor-grabbing ${surfaceClasses}`}
        >
          {status === 'loading' && (
            <div className="absolute inset-0 flex items-center justify-center p-4 text-center text-xs opacity-50">
              {t('mermaid.rendering')}
            </div>
          )}
          <div
            ref={stageRef}
            className="flex min-h-full w-full items-center justify-center origin-top-left will-change-transform p-4"
          >
            {/* w-full keeps Mermaid's width="100%" SVG from collapsing to 300px inside the flex stage. */}
            <div
              ref={containerRef}
              hidden={status !== 'ready'}
              className="flex w-full justify-center [&>svg]:block [&>svg]:h-auto [&>svg]:max-w-full"
            />
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
