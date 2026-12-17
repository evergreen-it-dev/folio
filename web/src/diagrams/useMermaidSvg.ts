import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import mermaid from 'mermaid';
import { ensureMermaidInitialized, onMermaidThemeChange } from './mermaidSetup';
import { sanitizeMermaidId } from './mermaidId';
import { isStaleChunkError, tryReloadForStaleChunk } from '../app/stale-chunk';
import './i18n/register';

export type MermaidRenderStatus = 'loading' | 'ready' | 'error';

export interface UseMermaidSvgOptions {
  /** Called whenever this diagram fails to parse/render. */
  onError?: (message: string) => void;
  /** Extra dependencies that force re-mounting the SVG into a fresh container DOM node. */
  deps?: readonly unknown[];
}

export interface UseMermaidSvgResult {
  containerRef: RefObject<HTMLDivElement | null>;
  status: MermaidRenderStatus;
  errorMessage: string;
  themeTick: number;
}

const EMPTY_DEPS: readonly unknown[] = [];

// Monotonic per-instance counter so separate React roots (e.g. a CodeMirror
// widget and its fullscreen portal) never generate colliding SVG ids.
let nextInstanceId = 0;

/**
 * Shared mermaid@11 client-side rendering hook for inline blocks and fullscreen
 * lightboxes. Renders into a plain (React-unmanaged) container via innerHTML
 * with a unique per-instance, per-attempt render id.
 */
export function useMermaidSvg(code: string, options: UseMermaidSvgOptions = {}): UseMermaidSvgResult {
  const { t } = useTranslation('diagrams');
  const rawId = useId();
  const baseId = useMemo(() => sanitizeMermaidId(rawId), [rawId]);
  const instanceIdRef = useRef<number | null>(null);
  if (instanceIdRef.current === null) {
    instanceIdRef.current = ++nextInstanceId;
  }

  const containerRef = useRef<HTMLDivElement | null>(null);
  const renderCount = useRef(0);
  const onErrorRef = useRef(options.onError);
  onErrorRef.current = options.onError;
  const tRef = useRef(t);
  tRef.current = t;

  const [status, setStatus] = useState<MermaidRenderStatus>('loading');
  const [errorMessage, setErrorMessage] = useState('');
  const [themeTick, setThemeTick] = useState(0);

  // Re-render every mounted diagram whenever the active color scheme flips.
  useEffect(() => onMermaidThemeChange(() => setThemeTick((n) => n + 1)), []);

  const extraDeps = options.deps ?? EMPTY_DEPS;

  useEffect(() => {
    let cancelled = false;
    ensureMermaidInitialized();
    setStatus('loading');
    // Fresh id per attempt: mermaid briefly mounts a hidden measurement node
    // under this id, and per-instance + per-attempt uniqueness avoids SVG
    // <marker>/<clipPath> id collisions when a lightbox overlays an inline block.
    const renderId = `${baseId}-${instanceIdRef.current}-${++renderCount.current}`;

    (async () => {
      try {
        const { svg, bindFunctions } = await mermaid.render(renderId, code);
        if (cancelled) return;
        const el = containerRef.current;
        if (!el) return;
        el.innerHTML = svg;
        bindFunctions?.(el);
        setStatus('ready');
      } catch (err) {
        if (cancelled) return;
        // A lazily-loaded mermaid diagram-type chunk gone stale after a deploy
        // throws here — reload once per tab if that's what happened.
        if (tryReloadForStaleChunk(err)) return;
        const message = isStaleChunkError(err)
          ? tRef.current('mermaid.staleVersion')
          : err instanceof Error
            ? err.message
            : String(err);
        setErrorMessage(message);
        setStatus('error');
        onErrorRef.current?.(message);
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, baseId, themeTick, ...extraDeps]);

  return { containerRef, status, errorMessage, themeTick };
}
