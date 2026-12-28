import { useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type * as Y from 'yjs';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import { indexReactions } from './reactionsModel';
import { resolveUserName, shapeHistory, type ShapeHistory } from './shapeHistory';
import './i18n/register';

const GAP_PX = 6;
const CARD_WIDTH_PX = 240;

interface Placed {
  history: ShapeHistory;
  left: number;
  top: number;
}

export interface BoardShapeHistoryProps {
  api: ExcalidrawImperativeAPI | null;
  containerRef: RefObject<HTMLElement | null>;
  /** The room's `elements` map: the stamps live on the stored copy, Excalidraw's own scene copy lacks them. */
  elements: Y.Map<unknown> | null;
  reactions: Y.Map<unknown> | null;
  /** Current viewer's id (shown as "You") and the names known for other ids (peers + space users). */
  userId: string;
  names: Readonly<Record<string, string>>;
}

/**
 * Excalidraw has no public hook for its context menu, so this listens for `contextmenu` on the
 * board container and, once Excalidraw has selected the shape under the cursor, draws a small
 * "History" card beside its native menu. Gone on the next pointerdown, key press, wheel or resize.
 */
export function BoardShapeHistory({ api, containerRef, elements, reactions, userId, names }: BoardShapeHistoryProps) {
  const { t, i18n } = useTranslation('diagrams');
  const [placed, setPlaced] = useState<Placed | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!api || !container) return;
    let frame = 0;
    const hide = () => {
      cancelAnimationFrame(frame);
      setPlaced(null);
    };
    const onContextMenu = () => {
      hide();
      let tries = 0;
      const attempt = () => {
        const menu = container.querySelector<HTMLElement>('.context-menu');
        if (!menu) {
          if (++tries < 10) frame = requestAnimationFrame(attempt);
          return;
        }
        const selected = api.getAppState().selectedElementIds;
        const scene = api.getSceneElements();
        const ids = Object.keys(selected).filter((id) => selected[id]);
        if (ids.length !== 1) return;
        let el: ExcalidrawElement | undefined = scene.find((e) => e.id === ids[0] && !e.isDeleted);
        const containerId = el && 'containerId' in el ? (el as { containerId?: string | null }).containerId : null;
        if (el && containerId) el = scene.find((e) => e.id === containerId && !e.isDeleted) ?? el;
        if (!el) return;
        const box = container.getBoundingClientRect();
        const m = menu.getBoundingClientRect();
        const roomRight = box.right - m.right >= CARD_WIDTH_PX + GAP_PX;
        const left = roomRight ? m.right - box.left + GAP_PX : Math.max(0, m.left - box.left - GAP_PX - CARD_WIDTH_PX);
        setPlaced({
          history: shapeHistory((elements?.get(el.id) as ExcalidrawElement | undefined) ?? el, reactions ? indexReactions(reactions) : null),
          left,
          top: Math.max(0, Math.min(m.top - box.top, box.height - 120)),
        });
      };
      frame = requestAnimationFrame(attempt);
    };
    const onPointerDown = (e: Event) => {
      if (!cardRef.current?.contains(e.target as Node)) hide();
    };
    container.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', hide, true);
    window.addEventListener('wheel', hide, { capture: true, passive: true });
    window.addEventListener('resize', hide);
    return () => {
      cancelAnimationFrame(frame);
      container.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', hide, true);
      window.removeEventListener('wheel', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, [api, containerRef, elements, reactions]);

  if (!placed) return null;
  const { history: h } = placed;
  const you = t('board.reactions.you');
  const who = (id: string | null) => {
    const name = id ? resolveUserName(id, names, userId, you) : null;
    // A guest's browser makes the name up, so it may be a member's.
    return name && id !== userId && id!.startsWith('guest:') ? `${name} (${t('board.history.guest')})` : name;
  };
  const when = (ms: number | null) => (ms ? new Date(ms).toLocaleString(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }) : null);
  const line = (name: string | null, at: number | null) => [name, when(at)].filter(Boolean).join(' · ');
  const added = h.createdBy || h.createdAt ? line(who(h.createdBy), h.createdAt) : t('board.history.unknown');
  const edited = line(who(h.updatedBy), h.updatedAt);

  return (
    <div className="pointer-events-none absolute inset-0 z-[4] overflow-hidden" data-board-shape-history-layer>
      <div
        ref={cardRef}
        data-board-shape-history
        className="pointer-events-auto absolute rounded-lg border border-neutral-300 bg-white p-2.5 text-xs text-neutral-800 shadow-lg dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200"
        style={{ left: placed.left, top: placed.top, width: CARD_WIDTH_PX }}
      >
        <div className="mb-1 font-semibold">{t('board.history.title')}</div>
        <div>
          <span className="text-neutral-500 dark:text-neutral-400">{t('board.history.added')}: </span>
          {added}
        </div>
        {edited && (
          <div>
            <span className="text-neutral-500 dark:text-neutral-400">{t('board.history.edited')}: </span>
            {edited}
          </div>
        )}
        {h.reactions.length > 0 && (
          <div className="mt-1.5 border-t border-neutral-200 pt-1.5 dark:border-neutral-700">
            <div className="text-neutral-500 dark:text-neutral-400">{t('board.history.reactions')}</div>
            {h.reactions.map((r) => (
              <div key={r.emoji}>
                <span className="mr-1">{r.emoji}</span>
                {r.userIds.map((id) => who(id) ?? '?').join(', ')}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
