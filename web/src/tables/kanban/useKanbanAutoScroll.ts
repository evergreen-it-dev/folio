import { useCallback, useEffect, useRef, type DragEvent, type RefObject } from 'react';

const EDGE_PX = 48;
const MAX_STEP_PX = 12;

/** Signed scroll step for a pointer at `pos` inside [start, end]: faster the closer it is to an edge. */
function edgeStep(pos: number, start: number, end: number): number {
  if (pos < start + EDGE_PX) return -Math.ceil(MAX_STEP_PX * Math.min(1, (start + EDGE_PX - pos) / EDGE_PX));
  if (pos > end - EDGE_PX) return Math.ceil(MAX_STEP_PX * Math.min(1, (pos - (end - EDGE_PX)) / EDGE_PX));
  return 0;
}

/**
 * Native HTML5 drag does not scroll nested overflow containers: while a card is
 * dragged, scroll the board sideways and the hovered column's list up or down
 * when the pointer nears their edges. Returns the dragover handler to feed it.
 */
export function useKanbanAutoScroll(boardRef: RefObject<HTMLElement | null>, active: boolean): (event: DragEvent) => void {
  const pointer = useRef<{ x: number; y: number; list: HTMLElement | null } | null>(null);

  useEffect(() => {
    if (!active) return;
    let frame = requestAnimationFrame(function tick() {
      const p = pointer.current;
      const board = boardRef.current;
      if (p && board) {
        const b = board.getBoundingClientRect();
        board.scrollLeft += edgeStep(p.x, b.left, b.right);
        if (p.list) {
          const l = p.list.getBoundingClientRect();
          p.list.scrollTop += edgeStep(p.y, l.top, l.bottom);
        }
      }
      frame = requestAnimationFrame(tick);
    });
    const stop = () => {
      pointer.current = null;
    };
    const onWindowDragOver = (event: globalThis.DragEvent) => {
      const board = boardRef.current;
      if (!board || !(event.target instanceof Node) || !board.contains(event.target)) {
        pointer.current = null;
      }
    };
    const onBoardDragLeave = (event: globalThis.DragEvent) => {
      const board = boardRef.current;
      if (!board || !(event.relatedTarget instanceof Node) || !board.contains(event.relatedTarget)) {
        pointer.current = null;
      }
    };
    const board = boardRef.current;
    window.addEventListener('drop', stop, true);
    window.addEventListener('dragend', stop, true);
    window.addEventListener('dragover', onWindowDragOver, true);
    board?.addEventListener('dragleave', onBoardDragLeave);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('drop', stop, true);
      window.removeEventListener('dragend', stop, true);
      window.removeEventListener('dragover', onWindowDragOver, true);
      board?.removeEventListener('dragleave', onBoardDragLeave);
      pointer.current = null;
    };
  }, [active, boardRef]);

  return useCallback((event: DragEvent) => {
    const list = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-kanban-list]') : null;
    pointer.current = { x: event.clientX, y: event.clientY, list };
  }, []);
}
