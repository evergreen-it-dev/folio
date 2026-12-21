import { useEffect, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { RowMoveTarget, TableColumn, TableRow } from '@shared/contracts';
import type { KanbanColumnGroup } from '@shared/tables/kanban';
import { Chip } from '../cells/Chip';
import { Button } from '../ui/Button';
import type { TableCommentsProps } from '../types';
import { KanbanCard, type KanbanDropEdge, type KanbanMoveTarget, type KanbanReorder } from './KanbanCard';

export const KANBAN_PAGE_SIZE = 50;

/** Insertion point during a drag: before/after a card, or the column's bottom (`targetRowId: null`). */
export interface KanbanDropIndicator {
  columnKey: string;
  targetRowId: string | null;
  edge: KanbanDropEdge;
}

function reorderFor(rows: readonly TableRow[], idx: number, sorted: boolean): KanbanReorder {
  const last = rows.length - 1;
  return {
    sorted,
    up: idx > 0 ? { before: rows[idx - 1].id } : null,
    down: idx < last ? { after: rows[idx + 1].id } : null,
    top: idx > 0 ? { before: rows[0].id } : null,
    bottom: idx < last ? { after: rows[last].id } : null,
  };
}

export interface KanbanColumnProps {
  group: KanbanColumnGroup;
  titleColumn?: TableColumn;
  secondaryColumns: readonly TableColumn[];
  moveTargets: readonly KanbanMoveTarget[];
  readOnly: boolean;
  /** The view has a sort: manual order is not what is shown, so no reordering here. */
  isSorted: boolean;
  draggedRowId: string | null;
  dropIndicator: KanbanDropIndicator | null;
  canAcceptDrop: () => boolean;
  isDropTarget: boolean;
  visibleLimit: number;
  comments?: TableCommentsProps;
  onShowMore: (columnKey: string) => void;
  onDragOverColumn: (belowLastCard: boolean) => void;
  onDragOverCard: (rowId: string, edge: KanbanDropEdge) => void;
  onDragLeaveColumn: (columnKey: string) => void;
  onDropOnColumn: (group: KanbanColumnGroup) => void;
  onCardDragStart: (rowId: string, sourceKey: string) => void;
  onCardDragEnd: () => void;
  onOpenRow: (rowId: string) => void;
  onMoveCard: (row: TableRow, target: KanbanMoveTarget, sourceKey: string, viaMenu: boolean) => void;
  onReorderCard: (row: TableRow, target: RowMoveTarget, columnKey: string) => void;
  onDeleteCard: (row: TableRow) => void;
  onCreateCard: (group: KanbanColumnGroup, title: string) => void;
}

export function KanbanColumn({
  group,
  titleColumn,
  secondaryColumns,
  moveTargets,
  readOnly,
  isSorted,
  draggedRowId,
  dropIndicator,
  canAcceptDrop,
  isDropTarget,
  visibleLimit,
  comments,
  onShowMore,
  onDragOverColumn,
  onDragOverCard,
  onDragLeaveColumn,
  onDropOnColumn,
  onCardDragStart,
  onCardDragEnd,
  onOpenRow,
  onMoveCard,
  onReorderCard,
  onDeleteCard,
  onCreateCard,
}: KanbanColumnProps) {
  const { t } = useTranslation('tables');
  const [adding, setAdding] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (adding) inputRef.current?.focus();
  }, [adding]);

  const columnLabel = group.kind === 'empty' ? t('kanban.noValue') : group.value;
  const visibleRows = group.rows.slice(0, visibleLimit);
  const remaining = group.rows.length - visibleRows.length;

  function submitNewCard() {
    const trimmed = draftTitle.trim();
    if (!trimmed) return;
    onCreateCard(group, trimmed);
    setDraftTitle('');
    inputRef.current?.focus();
  }

  function closeComposer() {
    setAdding(false);
    setDraftTitle('');
    requestAnimationFrame(() => addButtonRef.current?.focus());
  }

  return (
    <section
      data-testid="kanban-column"
      data-kanban-column={group.key}
      aria-label={`${columnLabel} (${group.rows.length})`}
      onDragOver={(event) => {
        if (!canAcceptDrop()) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        // Only below the last card means "bottom": the gaps between cards and the header keep the current line.
        const cards = listRef.current?.querySelectorAll('[data-testid="kanban-card"]');
        const lastCard = cards && cards.length > 0 ? cards[cards.length - 1] : null;
        const belowLastCard = !lastCard || event.clientY > lastCard.getBoundingClientRect().bottom;
        if (belowLastCard && remaining > 0 && visibleRows.length > 0) {
          // Paginated column: the line sits after the last visible card, so anchor there instead of the hidden tail.
          onDragOverColumn(false);
          onDragOverCard(visibleRows[visibleRows.length - 1]!.id, 'after');
        } else {
          onDragOverColumn(belowLastCard);
        }
      }}
      onDragLeave={(event) => {
        // Ignore dragleave fired when crossing into a child inside the same column.
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        onDragLeaveColumn(group.key);
      }}
      onDrop={(event) => {
        if (!canAcceptDrop()) return;
        event.preventDefault();
        event.stopPropagation();
        onDropOnColumn(group);
      }}
      className={`flex h-full min-h-0 w-72 shrink-0 flex-col rounded-xl border bg-neutral-50/80 transition-colors dark:bg-neutral-900/50 ${
        isDropTarget
          ? 'border-blue-500 bg-blue-50/50 ring-2 ring-blue-500/30 dark:border-blue-400 dark:bg-blue-950/20 dark:ring-blue-400/30'
          : 'border-neutral-200/80 dark:border-neutral-800'
      }`}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          {group.kind === 'option' && (
            <span title={group.description} className="min-w-0">
              <Chip value={group.value} color={group.color} />
            </span>
          )}
          {group.kind === 'empty' && (
            <span className="truncate text-xs font-medium text-neutral-500 dark:text-neutral-400">
              {t('kanban.noValue')}
            </span>
          )}
          {group.kind === 'outOfList' && (
            <span className="flex min-w-0 items-center gap-1.5" title={t('cell.outOfList')}>
              <Chip value={group.value} outOfList />
              <span className="shrink-0 text-[10px] text-amber-700 dark:text-amber-300">
                {t('cell.outOfList')}
              </span>
            </span>
          )}
        </div>

        <span
          data-testid="kanban-column-count"
          className="shrink-0 rounded-full bg-neutral-200/70 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300"
        >
          {group.rows.length}
        </span>
      </header>

      {/* pt-1.5 leaves room for the first card's insertion line above it. */}
      <div ref={listRef} data-kanban-list className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2 pt-1.5">
        {visibleRows.map((row, idx) => (
          <KanbanCard
            key={row.id}
            row={row}
            titleColumn={titleColumn}
            secondaryColumns={secondaryColumns}
            currentColumnKey={group.key}
            moveTargets={moveTargets}
            readOnly={readOnly}
            dragging={draggedRowId === row.id}
            comments={comments}
            onOpenRow={onOpenRow}
            onMove={(cardRow, target, viaMenu) => onMoveCard(cardRow, target, group.key, viaMenu)}
            onDelete={onDeleteCard}
            onDragStart={(rowId) => onCardDragStart(rowId, group.key)}
            onDragEnd={onCardDragEnd}
            dropEdge={
              dropIndicator?.targetRowId === row.id
                ? dropIndicator.edge
                : dropIndicator && dropIndicator.targetRowId === null && idx === visibleRows.length - 1
                  ? 'after'
                  : null
            }
            onDragOverCard={readOnly ? undefined : onDragOverCard}
            reorder={!readOnly && group.rows.length > 1 ? reorderFor(group.rows, idx, isSorted) : undefined}
            onReorder={(cardRow, target) => onReorderCard(cardRow, target, group.key)}
          />
        ))}

        {group.rows.length === 0 && (
          <div className="rounded-lg border border-dashed border-neutral-200 px-3 py-4 text-center text-xs text-neutral-400 dark:border-neutral-800 dark:text-neutral-500">
            {t('kanban.emptyColumn')}
          </div>
        )}

        {remaining > 0 && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => onShowMore(group.key)}
            className="w-full justify-center text-xs text-neutral-500"
          >
            {t('kanban.showMore', { count: Math.min(KANBAN_PAGE_SIZE, remaining), remaining })}
          </Button>
        )}
      </div>

      {!readOnly && group.kind !== 'outOfList' && (
        <div className="shrink-0 border-t border-neutral-200/70 p-2 dark:border-neutral-800">
          {adding ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                submitNewCard();
              }}
              className="flex flex-col gap-1.5"
            >
              <input
                ref={inputRef}
                value={draftTitle}
                onChange={(event) => setDraftTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    closeComposer();
                  }
                }}
                placeholder={t('kanban.cardTitlePlaceholder')}
                aria-label={t('kanban.addCardIn', { column: columnLabel })}
                className="w-full rounded-md border border-neutral-300 bg-white px-2 py-1.5 text-xs text-neutral-900 outline-none focus-visible:border-blue-500 dark:border-neutral-600 dark:bg-neutral-900 dark:text-neutral-100"
              />
              <div className="flex items-center gap-1.5">
                <Button size="sm" variant="primary" type="submit" disabled={draftTitle.trim() === ''}>
                  {t('kanban.addCardSubmit')}
                </Button>
                <Button size="sm" variant="ghost" icon={<X size={12} />} onClick={closeComposer}>
                  {t('common.cancel')}
                </Button>
              </div>
            </form>
          ) : (
            <button
              ref={addButtonRef}
              type="button"
              data-kanban-column-add={group.key}
              aria-label={t('kanban.addCardIn', { column: columnLabel })}
              onClick={() => setAdding(true)}
              className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-neutral-500 transition-colors hover:bg-neutral-200/60 hover:text-neutral-800 focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
            >
              <Plus size={13} aria-hidden />
              <span>{t('kanban.addCard')}</span>
            </button>
          )}
        </div>
      )}
    </section>
  );
}
