import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy, Maximize2, ZoomIn, ZoomOut } from 'lucide-react';
import {
  attachMermaidZoomPan,
  MERMAID_BUTTON_STEP,
  type MermaidViewport,
  type MermaidZoomPanController,
} from './mermaidZoomPan';
import { MermaidLightbox } from './MermaidLightbox';
import { useMermaidSvg } from './useMermaidSvg';
import './i18n/register';

export interface MermaidBlockProps {
  code: string;
  /** Called whenever this diagram fails to parse/render (e.g. to surface it elsewhere in the UI). */
  onError?: (message: string) => void;
  /** Enables inline zoom/pan and the floating toolbar. Defaults to true. */
  interactive?: boolean;
}

const DEFAULT_VIEWPORT: MermaidViewport = { scale: 1, x: 0, y: 0 };

/**
 * Client-side mermaid@11 rendering. Renders into a plain (React-unmanaged)
 * container via useMermaidSvg() — React only ever controls this component's
 * own state/classNames, never that container's children.
 */
export function MermaidBlock({ code, onError, interactive = true }: MermaidBlockProps) {
  const { t } = useTranslation('diagrams');
  const { containerRef, status, errorMessage } = useMermaidSvg(code, {
    onError,
    // Toggling interactive remounts containerRef into a different DOM branch.
    deps: [interactive],
  });

  const hostRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<MermaidZoomPanController | null>(null);
  const fullscreenBtnRef = useRef<HTMLButtonElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevCodeRef = useRef(code);

  const [copied, setCopied] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [viewport, setViewport] = useState<MermaidViewport>(DEFAULT_VIEWPORT);

  const isError = status === 'error';

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (!interactive || isError) setFullscreen(false);
  }, [interactive, isError]);

  // Attach zoom/pan whenever interactive DOM nodes are mounted; re-runs only if
  // interactive flips or the block recovers from an error state (which remounts host/stage).
  useEffect(() => {
    if (!interactive || isError) {
      setViewport(DEFAULT_VIEWPORT);
      return;
    }
    const host = hostRef.current;
    const stage = stageRef.current;
    if (!host || !stage) return;

    const controller = attachMermaidZoomPan(host, stage, {
      wheelRequiresModifier: true,
      onChange: setViewport,
    });
    controllerRef.current = controller;
    return () => {
      controller.destroy();
      controllerRef.current = null;
    };
  }, [interactive, isError]);

  // Reset viewport when diagram source changes (e.g. reused slot across page
  // navigation), while preserving zoom/pan across theme-only re-renders.
  useEffect(() => {
    if (prevCodeRef.current === code) return;
    prevCodeRef.current = code;
    if (controllerRef.current) {
      controllerRef.current.reset();
    } else {
      setViewport(DEFAULT_VIEWPORT);
    }
  }, [code]);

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

  if (status === 'error') {
    return (
      <div className="my-4 rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-900 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200">
        <div data-reading-chrome="" className="mb-1.5 font-medium">
          {t('mermaid.errorTitle')}
        </div>
        {/* The raw parse-error message itself is mermaid's own (English,
            technical) output, not our UI copy — left untranslated on
            purpose, same as any other library/server error text. */}
        <p data-reading-chrome="" className="mb-2 break-words font-mono text-xs opacity-90">
          {errorMessage}
        </p>
        <pre className="overflow-x-auto rounded bg-black/5 p-2 text-xs dark:bg-white/10">
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  if (!interactive) {
    return (
      <div className="my-4 min-h-[2.5rem]">
        {status === 'loading' && (
          <div data-reading-chrome="" className="p-4 text-center text-xs opacity-50">
            {t('mermaid.rendering')}
          </div>
        )}
        <div
          ref={containerRef}
          hidden={status !== 'ready'}
          className="flex justify-center overflow-x-auto [&>svg]:block [&>svg]:h-auto [&>svg]:max-w-full"
        />
      </div>
    );
  }

  const isZoomed = viewport.scale !== 1 || viewport.x !== 0 || viewport.y !== 0;

  return (
    <div className="group relative my-4 min-h-[2.5rem]">
      {status === 'loading' && (
        <div data-reading-chrome="" className="p-4 text-center text-xs opacity-50">
          {t('mermaid.rendering')}
        </div>
      )}
      {/* Avoid overscroll-contain on an inline overflow-hidden host: Chromium treats it as a scroll container and blocks wheel scroll chaining to the page. */}
      <div
        ref={hostRef}
        hidden={status !== 'ready'}
        title={t('mermaid.hint')}
        className="overflow-hidden cursor-grab select-none touch-pan-y data-[panning=yes]:cursor-grabbing"
      >
        <div ref={stageRef} className="w-full origin-top-left will-change-transform print:transform-none!">
          <div
            ref={containerRef}
            className="flex justify-center [&>svg]:block [&>svg]:h-auto [&>svg]:max-w-full"
          />
        </div>
      </div>
      {status === 'ready' && (
        <div
          data-reading-chrome=""
          role="toolbar"
          aria-label={t('mermaid.toolbarAria')}
          className={`absolute right-2 top-2 z-10 flex items-center gap-0.5 rounded border border-neutral-300 bg-white/90 p-0.5 text-xs shadow-sm transition-opacity print:hidden dark:border-neutral-700 dark:bg-neutral-900/90 ${
            isZoomed ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100'
          }`}
        >
          <button
            type="button"
            onClick={() => controllerRef.current?.zoomBy(1 / MERMAID_BUTTON_STEP)}
            aria-label={t('mermaid.zoomOut')}
            title={t('mermaid.zoomOut')}
            className="flex h-6 w-6 items-center justify-center rounded hover:bg-neutral-200/70 dark:hover:bg-neutral-800"
          >
            <ZoomOut size={13} />
          </button>
          <button
            type="button"
            onClick={() => controllerRef.current?.reset()}
            aria-label={t('mermaid.zoomReset')}
            title={t('mermaid.zoomReset')}
            className="min-w-[3rem] rounded px-1.5 py-0.5 font-mono text-[11px] tabular-nums hover:bg-neutral-200/70 dark:hover:bg-neutral-800"
          >
            {Math.round(viewport.scale * 100)}%
          </button>
          <button
            type="button"
            onClick={() => controllerRef.current?.zoomBy(MERMAID_BUTTON_STEP)}
            aria-label={t('mermaid.zoomIn')}
            title={t('mermaid.zoomIn')}
            className="flex h-6 w-6 items-center justify-center rounded hover:bg-neutral-200/70 dark:hover:bg-neutral-800"
          >
            <ZoomIn size={13} />
          </button>
          <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-neutral-300 dark:bg-neutral-700" />
          <button
            ref={fullscreenBtnRef}
            type="button"
            onClick={() => setFullscreen(true)}
            aria-label={t('mermaid.fullscreen')}
            title={t('mermaid.fullscreen')}
            className="flex h-6 w-6 items-center justify-center rounded hover:bg-neutral-200/70 dark:hover:bg-neutral-800"
          >
            <Maximize2 size={13} />
          </button>
          <button
            type="button"
            onClick={handleCopy}
            aria-label={copied ? t('mermaid.copied') : t('mermaid.copySource')}
            title={copied ? t('mermaid.copied') : t('mermaid.copySource')}
            className="flex h-6 w-6 items-center justify-center rounded hover:bg-neutral-200/70 dark:hover:bg-neutral-800"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
        </div>
      )}
      {fullscreen && (
        <MermaidLightbox
          code={code}
          onClose={() => setFullscreen(false)}
          returnFocusTo={fullscreenBtnRef}
        />
      )}
    </div>
  );
}
