import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Columns3, Table2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TableColumn, TableDoc, TableRow, TableView } from '@shared/contracts';
import {
  groupRowsForKanban,
  isKanbanGroupableColumn,
  pickKanbanTitleColumn,
  type KanbanColumnGroup,
} from '@shared/tables/kanban';
import { AddColumnButton } from '../header/AddColumnButton';
import { Button } from '../ui/Button';
import { Select } from '../ui/Select';
import type { TableCommentsProps } from '../types';
import { cardTitleText, type KanbanMoveTarget } from './KanbanCard';
import { KANBAN_PAGE_SIZE, KanbanColumn } from './KanbanColumn';

export interface KanbanBoardProps {
  doc: TableDoc;
  rows: TableRow[];
  shownColumns: TableColumn[];
  view: TableView;
  /** True when the saved view is Kanban with a pruned (deleted) groupBy column. */
  wasSavedKanban?: boolean;
  readOnly: boolean;
  comments?: TableCommentsProps;
  onOpenRow: (rowId: string) => void;
  onMoveRow: (row: TableRow, targetValue: string | null, targetLabel: string, title: string) => void;
  onCreateRow: (groupColumn: TableColumn, targetValue: string | null, titleColumn: TableColumn | undefined, title: string) => {
    rowId: string;
    hiddenByFilter: boolean;
  };
  onDeleteRow: (row: TableRow, title: string) => void;
  onChangeGroupBy: (columnId: string) => void;
  onSwitchToTable: () => void;
  onAddColumn: (name: string, type: TableColumn['type']) => void;
  onCardBeyondFold?: (rowId: string, columnLabel: string) => void;
}

// Cap auto-expansion so a card sorted to position 5000 does not mount thousands of DOM nodes.
const KANBAN_MAX_AUTO_REVEAL = 250;

function escapeAttr(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
  return value.replace(/["\\]/g, '\\$&');
}

interface PendingFocus {
  rowId: string;
  sourceKey: string;
  fallbackRowId: string | null;
}

export function KanbanBoard({
  doc,
  rows,
  shownColumns,
  view,
  wasSavedKanban = false,
  readOnly,
  comments,
  onOpenRow,
  onMoveRow,
  onCreateRow,
  onDeleteRow,
  onChangeGroupBy,
  onSwitchToTable,
  onAddColumn,
  onCardBeyondFold,
}: KanbanBoardProps) {
  const { t } = useTranslation('tables');
  const boardRef = useRef<HTMLDivElement>(null);

  const eligibleColumns = useMemo(() => doc.columns.filter(isKanbanGroupableColumn), [doc.columns]);
  const rawGroupColumn = useMemo(
    () => (view.groupBy ? doc.columns.find((col) => col.id === view.groupBy) : undefined),
    [doc.columns, view.groupBy],
  );
  const groupColumn = rawGroupColumn && isKanbanGroupableColumn(rawGroupColumn) ? rawGroupColumn : undefined;

  const groups = useMemo(
    () => (groupColumn ? groupRowsForKanban(rows, groupColumn) : []),
    [rows, groupColumn],
  );

  const titleColumn = useMemo(
    () => (groupColumn ? pickKanbanTitleColumn(shownColumns, groupColumn.id) : undefined),
    [shownColumns, groupColumn],
  );

  const secondaryColumns = useMemo(
    () =>
      groupColumn
        ? shownColumns.filter((col) => col.id !== groupColumn.id && col.id !== titleColumn?.id)
        : [],
    [shownColumns, groupColumn, titleColumn],
  );

  const moveTargets = useMemo<KanbanMoveTarget[]>(() => {
    if (!groupColumn) return [];
    const declared: KanbanMoveTarget[] = (groupColumn.options ?? []).map((opt) => ({
      key: `opt:${opt.value}`,
      label: opt.value,
      value: opt.value,
      color: opt.color ?? 'gray',
    }));
    declared.push({ key: 'empty', label: t('kanban.noValue'), value: null });
    return declared;
  }, [groupColumn, t]);

  const [visibleLimits, setVisibleLimits] = useState<Record<string, number>>({});
  const visibleLimitsRef = useRef(visibleLimits);
  visibleLimitsRef.current = visibleLimits;
  useEffect(() => {
    setVisibleLimits({});
  }, [groupColumn?.id, view.id]);

  const [dragState, setDragState] = useState<{ rowId: string; sourceKey: string } | null>(null);
  // Sync ref mirrors dragState so dragover/drop never miss an event before React commits.
  const dragRef = useRef<{ rowId: string; sourceKey: string } | null>(null);
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState<{ seq: number; text: string }>({ seq: 0, text: '' });
  const pendingFocusRef = useRef<PendingFocus | null>(null);
  const pendingRevealRef = useRef<{ rowId: string; columnKey: string } | null>(null);

  const announce = useCallback((text: string) => {
    setAnnouncement((prev) => ({ seq: prev.seq + 1, text }));
  }, []);

  // Clear stuck drag state if the dragged card disappears via a concurrent edit or misses dragend.
  useEffect(() => {
    if (!dragState) return;
    if (!rows.some((row) => row.id === dragState.rowId)) {
      dragRef.current = null;
      setDragState(null);
      setDropTargetKey(null);
      return;
    }
    const clear = () => {
      dragRef.current = null;
      setDragState(null);
      setDropTargetKey(null);
    };
    window.addEventListener('dragend', clear);
    return () => window.removeEventListener('dragend', clear);
  }, [dragState, rows]);

  // Expand a column's visible slice to reveal a newly moved or created card at its real sorted index.
  useEffect(() => {
    const pending = pendingRevealRef.current;
    if (!pending) return;
    const targetGroup = groups.find((g) => g.key === pending.columnKey);
    if (!targetGroup) {
      pendingRevealRef.current = null;
      return;
    }
    const idx = targetGroup.rows.findIndex((r) => r.id === pending.rowId);
    if (idx === -1) {
      // Clear pending if the row is in the doc but filtered out of this view so clearing filters later never fires a stale toast.
      if (doc.rows.some((r) => r.id === pending.rowId) && !rows.some((r) => r.id === pending.rowId)) {
        pendingRevealRef.current = null;
      }
      return;
    }
    pendingRevealRef.current = null;
    const currentLimit = visibleLimitsRef.current[pending.columnKey] ?? KANBAN_PAGE_SIZE;
    if (idx < currentLimit) return;
    if (idx > KANBAN_MAX_AUTO_REVEAL) {
      const targetLabel = targetGroup.kind === 'empty' ? t('kanban.noValue') : targetGroup.value;
      announce(t('kanban.cardBelowFold', { column: targetLabel }));
      onCardBeyondFold?.(pending.rowId, targetLabel);
      return;
    }
    setVisibleLimits((prev) => {
      const current = prev[pending.columnKey] ?? KANBAN_PAGE_SIZE;
      if (idx < current) return prev;
      return { ...prev, [pending.columnKey]: idx + 10 };
    });
  }, [announce, doc.rows, groups, onCardBeyondFold, rows, t]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    const root = boardRef.current;
    if (!root) return;

    const frame = requestAnimationFrame(() => {
      if (pendingFocusRef.current !== pending) return;
      pendingFocusRef.current = null;
      const movedTrigger = root.querySelector<HTMLButtonElement>(
        `[data-kanban-card-actions="${escapeAttr(pending.rowId)}"] button`,
      );
      if (movedTrigger) {
        movedTrigger.focus();
        return;
      }
      if (pending.fallbackRowId) {
        const fallbackTrigger = root.querySelector<HTMLButtonElement>(
          `[data-kanban-card-actions="${escapeAttr(pending.fallbackRowId)}"] button`,
        );
        if (fallbackTrigger) {
          fallbackTrigger.focus();
          return;
        }
      }
      const addBtn = root.querySelector<HTMLButtonElement>(
        `[data-kanban-column-add="${escapeAttr(pending.sourceKey)}"]`,
      );
      addBtn?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [groups]);

  const handleShowMore = useCallback((columnKey: string) => {
    setVisibleLimits((prev) => ({
      ...prev,
      [columnKey]: (prev[columnKey] ?? KANBAN_PAGE_SIZE) + KANBAN_PAGE_SIZE,
    }));
  }, []);

  const handleMoveCard = useCallback(
    (row: TableRow, target: KanbanMoveTarget, sourceKey: string, viaMenu: boolean) => {
      if (target.key === sourceKey) return;
      const title = cardTitleText(row, titleColumn, t('kanban.untitled'));
      if (viaMenu) {
        const sourceGroup = groups.find((g) => g.key === sourceKey);
        const idx = sourceGroup ? sourceGroup.rows.findIndex((r) => r.id === row.id) : -1;
        const fallbackRow = sourceGroup?.rows[idx + 1] ?? sourceGroup?.rows[idx - 1] ?? null;
        pendingFocusRef.current = {
          rowId: row.id,
          sourceKey,
          fallbackRowId: fallbackRow?.id ?? null,
        };
      }
      pendingRevealRef.current = { rowId: row.id, columnKey: target.key };
      onMoveRow(row, target.value, target.label, title);
      announce(t('kanban.movedAnnouncement', { title, column: target.label }));
    },
    [announce, groups, onMoveRow, t, titleColumn],
  );

  const handleDropOnColumn = useCallback(
    (targetGroup: KanbanColumnGroup) => {
      const activeDrag = dragRef.current ?? dragState;
      dragRef.current = null;
      setDragState(null);
      setDropTargetKey(null);
      if (!activeDrag || activeDrag.sourceKey === targetGroup.key || targetGroup.kind === 'outOfList') return;
      const row = rows.find((r) => r.id === activeDrag.rowId);
      if (!row) return;
      const targetLabel = targetGroup.kind === 'empty' ? t('kanban.noValue') : targetGroup.value;
      handleMoveCard(
        row,
        { key: targetGroup.key, label: targetLabel, value: targetGroup.value },
        activeDrag.sourceKey,
        false,
      );
    },
    [dragState, handleMoveCard, rows, t],
  );

  const handleCreateCard = useCallback(
    (group: KanbanColumnGroup, title: string) => {
      if (!groupColumn) return;
      const targetLabel = group.kind === 'empty' ? t('kanban.noValue') : group.value;
      const { rowId, hiddenByFilter } = onCreateRow(groupColumn, group.value, titleColumn, title);
      if (!hiddenByFilter) pendingRevealRef.current = { rowId, columnKey: group.key };
      announce(
        hiddenByFilter
          ? t('kanban.createdHidden')
          : t('kanban.createdAnnouncement', { title, column: targetLabel }),
      );
    },
    [announce, groupColumn, onCreateRow, t, titleColumn],
  );

  const handleDeleteCard = useCallback(
    (row: TableRow) => {
      const title = cardTitleText(row, titleColumn, t('kanban.untitled'));
      onDeleteRow(row, title);
    },
    [onDeleteRow, t, titleColumn],
  );

  if (!groupColumn) {
    let reason: string;
    if (!view.groupBy) {
      if (wasSavedKanban) reason = t('kanban.fallbackDeleted');
      else reason = eligibleColumns.length === 0 ? t('kanban.fallbackNoColumns') : t('kanban.fallbackPickColumn');
    } else if (!rawGroupColumn) {
      reason = t('kanban.fallbackDeleted');
    } else if (rawGroupColumn.type === 'select' && rawGroupColumn.multiple) {
      reason = t('kanban.fallbackMultiple', { name: rawGroupColumn.name });
    } else {
      reason = t('kanban.fallbackIncompatible', { name: rawGroupColumn.name });
    }

    return (
      <div
        data-testid="kanban-fallback"
        className="flex h-full flex-1 items-center justify-center p-6"
      >
        <div className="flex max-w-md flex-col items-center gap-4 rounded-xl border border-neutral-200 bg-white p-6 text-center shadow-xs dark:border-neutral-700 dark:bg-neutral-900">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-amber-50 text-amber-600 dark:bg-amber-950/40 dark:text-amber-300">
            {view.groupBy ? <AlertCircle size={20} /> : <Columns3 size={20} />}
          </div>
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-neutral-900 dark:text-neutral-100">
              {t('kanban.fallbackTitle')}
            </h2>
            <p className="text-xs text-neutral-500 dark:text-neutral-400">{reason}</p>
          </div>

          {eligibleColumns.length > 0 && (
            <div className="flex w-full items-center justify-center gap-2">
              <Select
                label={t('toolbar.groupBy')}
                value=""
                onChange={(colId) => {
                  if (colId) onChangeGroupBy(colId);
                }}
                options={[
                  { value: '', label: t('kanban.chooseGroupColumn') },
                  ...eligibleColumns.map((col) => ({ value: col.id, label: col.name })),
                ]}
              />
            </div>
          )}

          <div className="flex flex-wrap items-center justify-center gap-2">
            {!readOnly && eligibleColumns.length === 0 && (
              <AddColumnButton variant="full" onCreate={onAddColumn} />
            )}
            <Button size="sm" icon={<Table2 size={13} />} onClick={onSwitchToTable}>
              {t('kanban.switchToTable')}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={boardRef}
      data-testid="kanban-board"
      className="flex h-full min-h-0 flex-1 gap-3 overflow-x-auto p-3"
    >
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        <span key={announcement.seq}>{announcement.text}</span>
      </div>

      {groups.map((group) => {
        const isDroppableColumn = group.kind !== 'outOfList';
        const canAcceptDropNow = () =>
          !readOnly && isDroppableColumn && dragRef.current !== null && dragRef.current.sourceKey !== group.key;
        const canAcceptDrop = !readOnly && isDroppableColumn && dragState !== null && dragState.sourceKey !== group.key;
        return (
          <KanbanColumn
            key={group.key}
            group={group}
            titleColumn={titleColumn}
            secondaryColumns={secondaryColumns}
            moveTargets={moveTargets}
            readOnly={readOnly}
            draggedRowId={dragState?.rowId ?? null}
            canAcceptDrop={canAcceptDropNow}
            isDropTarget={canAcceptDrop && dropTargetKey === group.key}
            visibleLimit={visibleLimits[group.key] ?? KANBAN_PAGE_SIZE}
            comments={comments}
            onShowMore={handleShowMore}
            onDragOverColumn={setDropTargetKey}
            onDragLeaveColumn={(key) => setDropTargetKey((prev) => (prev === key ? null : prev))}
            onDropOnColumn={handleDropOnColumn}
            onCardDragStart={(rowId, sourceKey) => {
              const next = { rowId, sourceKey };
              dragRef.current = next;
              setDragState(next);
            }}
            onCardDragEnd={() => {
              dragRef.current = null;
              setDragState(null);
              setDropTargetKey(null);
            }}
            onOpenRow={onOpenRow}
            onMoveCard={handleMoveCard}
            onDeleteCard={handleDeleteCard}
            onCreateCard={handleCreateCard}
          />
        );
      })}
    </div>
  );
}
