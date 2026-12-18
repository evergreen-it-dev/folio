/**
 * Mermaid in live mode: `MermaidWidget` replaces a fence with the diagram it
 * describes, which the reader can zoom and pan in place; a DOUBLE click (or
 * the pencil) opens the visual editor.
 *
 * Round 21 (owner's manual test of round 20) removed the middle step this file
 * used to have. Clicking a diagram used to put the caret inside the fence,
 * which revealed the markdown source with a live preview underneath it
 * (`MermaidPreviewWidget`) — one more thing to read and one more click before
 * the editor the author actually wanted. Live mode now goes straight to the
 * modal; the raw fence stays one keystroke away in source mode, and the pencil
 * on the block is the alternative entry into the same modal.
 *
 * 11.09 (owner): a SINGLE click no longer opens that modal. A diagram is
 * something you read far more often than you edit, and on a big one the first
 * thing you want is to look closer — which a click-to-edit handler made
 * impossible, since every attempt to grab the canvas threw you into the
 * editor. So the plain press now pans, Ctrl/Cmd+wheel zooms, the toolbar
 * carries explicit zoom buttons for anyone without a wheel, and editing moved
 * to the double click (plus the pencil, which was always there).
 *
 * Wheel WITHOUT a modifier is deliberately left alone: the diagram sits in the
 * middle of a document, and a widget that swallows the scroll is a widget you
 * cannot scroll past.
 */
import { useEffect, useMemo, useState } from 'react';
import { syntaxTree } from '@codemirror/language';
import { EditorView, WidgetType } from '@codemirror/view';
import {
  attachMermaidZoomPan,
  MERMAID_BUTTON_STEP,
  MermaidBlock,
  MermaidLightbox,
  type MermaidZoomPanController,
} from '../diagrams';
import { debounce } from './debounce';
import { editorServicesFacet, setBlockAnchor } from './editor-services';
import { t } from './i18n';
import { iconButton } from './icons';
import { mermaidFenceAt } from './live-decorations';
import { mountReact, unmountReact } from './react-host';
import { showToast } from './toast';

/** Long enough that mermaid isn't re-parsed per keystroke, short enough to feel live. */
export const PREVIEW_DEBOUNCE_MS = 350;

const cleanups = new WeakMap<HTMLElement, () => void>();

/** Renders mermaid from a value that keeps changing, without re-parsing per keystroke. */
export function DebouncedMermaid({ code, delay = PREVIEW_DEBOUNCE_MS }: { code: string; delay?: number }) {
  const [shown, setShown] = useState(code);
  const push = useMemo(() => debounce((next: string) => setShown(next), delay), [delay]);

  useEffect(() => {
    push(code);
  }, [code, push]);
  useEffect(() => () => push.cancel(), [push]);

  return <MermaidBlock code={shown} />;
}

/** Resolve the fence around a widget and hand it to the modal editor. */
function openModalFor(view: EditorView, dom: HTMLElement): void {
  const fence = mermaidFenceAt(view.state.doc, syntaxTree(view.state), view.posAtDOM(dom));
  if (!fence) {
    showToast(view, t('mermaid.notFound'));
    return;
  }
  view.dispatch({ effects: setBlockAnchor.of(fence.from) });
  view.state.facet(editorServicesFacet).openMermaidEditor({ view, code: fence.code });
}

function toolbar(
  view: EditorView,
  dom: HTMLElement,
  zoom: MermaidZoomPanController,
  onFullscreen: (trigger: HTMLButtonElement) => void,
): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'cm-md-blocktools';
  bar.appendChild(iconButton('zoomOut', t('mermaid.zoomOut'), () => zoom.zoomBy(1 / MERMAID_BUTTON_STEP)));
  bar.appendChild(iconButton('zoomIn', t('mermaid.zoomIn'), () => zoom.zoomBy(MERMAID_BUTTON_STEP)));
  bar.appendChild(iconButton('fit', t('mermaid.zoomReset'), () => zoom.reset()));
  const fullscreenBtn = iconButton('maximize', t('mermaid.fullscreen'), () => onFullscreen(fullscreenBtn));
  bar.appendChild(fullscreenBtn);
  bar.appendChild(iconButton('pencil', t('mermaid.edit'), () => openModalFor(view, dom)));
  return bar;
}

export class MermaidWidget extends WidgetType {
  constructor(readonly code: string) {
    super();
  }

  eq(other: MermaidWidget): boolean {
    return other.code === this.code;
  }

  get estimatedHeight(): number {
    return 180;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-md-block cm-md-mermaid';
    wrap.contentEditable = 'false';

    const host = document.createElement('div');
    host.className = 'cm-md-mermaid__host';
    host.title = t('mermaid.doubleClickToEdit');
    wrap.appendChild(host);

    // The transform lives on a stage INSIDE the host: the host stays the
    // fixed window the diagram moves within, so a zoomed-in diagram cannot
    // push the surrounding text around.
    const stage = document.createElement('div');
    stage.className = 'cm-md-mermaid__stage';
    host.appendChild(stage);
    // Live mode owns the zoom/pan host and blocktools toolbar, so disable MermaidBlock's inline chrome.
    mountReact(stage, <MermaidBlock code={this.code} interactive={false} />);

    const zoom = attachMermaidZoomPan(host, stage, { wheelRequiresModifier: true });

    let lightboxHost: HTMLDivElement | null = null;
    const closeLightbox = () => {
      if (!lightboxHost) return;
      const target = lightboxHost;
      lightboxHost = null;
      unmountReact(target);
      target.remove();
    };
    const openLightbox = (trigger: HTMLButtonElement) => {
      if (lightboxHost) return;
      const target = document.createElement('div');
      lightboxHost = target;
      mountReact(target, <MermaidLightbox code={this.code} returnFocusTo={trigger} onClose={closeLightbox} />);
    };

    wrap.appendChild(toolbar(view, wrap, zoom, openLightbox));

    host.addEventListener('dblclick', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      openModalFor(view, wrap);
    });

    cleanups.set(wrap, () => {
      zoom.destroy();
      closeLightbox();
      unmountReact(stage);
    });

    return wrap;
  }

  destroy(dom: HTMLElement): void {
    const cleanup = cleanups.get(dom);
    if (cleanup) {
      cleanups.delete(dom);
      cleanup();
      return;
    }
    const stage = dom.querySelector<HTMLElement>('.cm-md-mermaid__stage');
    if (stage) unmountReact(stage);
  }
}
