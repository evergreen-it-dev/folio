import { ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpToLine, Check, ExternalLink, MessageSquare, MoreHorizontal, SquareArrowOutUpRight, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { RowMoveTarget, TableCellValue, TableColumn, TableRow } from '@shared/contracts';
import { Menu, MenuItem } from '../../app/ui/Menu';
import { Swatch, ValueChips } from '../cells/Chip';
import { parseLink } from '../cells/CellComponents';
import type { TableColor } from '../colors';
import { cellToText, formatCellText, isEmptyCellValue } from '../core';
import type { TableCommentsProps } from '../types';

export interface KanbanMoveTarget {
  key: string;
  label: string;
  value: string | null;
  color?: TableColor;
}

export type KanbanDropEdge = 'before' | 'after';

/** Keyboard/touch reorder targets for a card in its column; null = already there. */
export interface KanbanReorder {
  sorted: boolean;
  up: RowMoveTarget | null;
  down: RowMoveTarget | null;
  top: RowMoveTarget | null;
  bottom: RowMoveTarget | null;
}

export interface KanbanCardProps {
  row: TableRow;
  titleColumn?: TableColumn;
  secondaryColumns: readonly TableColumn[];
  currentColumnKey: string;
  moveTargets: readonly KanbanMoveTarget[];
  readOnly: boolean;
  dragging: boolean;
  comments?: TableCommentsProps;
  onOpenRow: (rowId: string) => void;
  onMove: (row: TableRow, target: KanbanMoveTarget, viaMenu: boolean) => void;
  onDelete: (row: TableRow) => void;
  onDragStart: (rowId: string) => void;
  onDragEnd: () => void;
  /** Where the insertion line is drawn on this card during a drag. */
  dropEdge?: KanbanDropEdge | null;
  onDragOverCard?: (rowId: string, edge: KanbanDropEdge) => void;
  /** Absent when the column holds one card. */
  reorder?: KanbanReorder;
  onReorder?: (row: TableRow, target: RowMoveTarget) => void;
}

function isSafeLinkUrl(url: string): boolean {
  return /^(https?:\/\/|mailto:|\/(?!\/))/i.test(url.trim());
}

export function cardTitleText(row: TableRow, titleColumn: TableColumn | undefined, fallback: string): string {
  if (!titleColumn) return fallback;
  const raw = row.values[titleColumn.id] ?? null;
  if (isEmptyCellValue(titleColumn, raw)) return fallback;
  if (titleColumn.type === 'link') {
    const { label, url } = parseLink(cellToText(raw));
    return label || url || fallback;
  }
  const text = formatCellText(titleColumn, raw).trim();
  return text === '' ? fallback : text;
}

function CardField({ column, value }: { column: TableColumn; value: TableCellValue }) {
  const { t } = useTranslation('tables');

  if (column.type === 'checkbox') {
    if (value !== true) return null;
    return (
      <div className="flex items-center gap-1.5 text-xs text-neutral-600 dark:text-neutral-300">
        <Check size={12} aria-hidden className="shrink-0 text-emerald-600 dark:text-emerald-400" />
        <span className="truncate">{column.name}</span>
      </div>
    );
  }

  if (isEmptyCellValue(column, value)) return null;

  if (column.type === 'select' || column.type === 'status' || column.type === 'user') {
    const items = Array.isArray(value) ? value : [cellToText(value)];
    const nonEmpty = items.filter((item) => item !== '');
    if (nonEmpty.length === 0) return null;
    return (
      <div className="flex flex-wrap items-center gap-1">
        <ValueChips column={column} value={nonEmpty} />
      </div>
    );
  }

  if (column.type === 'link') {
    const { label, url } = parseLink(cellToText(value));
    if (!url) return null;
    const safe = isSafeLinkUrl(url);
    return (
      <div className="flex items-center gap-1 text-xs">
        <span className="shrink-0 text-neutral-400 dark:text-neutral-500">{column.name}:</span>
        {safe ? (
          <a
            href={url}
            target="_blank"
            rel="noreferrer noopener"
            aria-label={`${column.name}: ${label || url} (${t('cell.openLink')})`}
            onClick={(event) => event.stopPropagation()}
            className="inline-flex min-w-0 items-center gap-1 truncate text-blue-600 hover:underline dark:text-blue-400"
          >
            <span className="truncate">{label || url}</span>
            <ExternalLink size={10} aria-hidden className="shrink-0" />
          </a>
        ) : (
          <span className="truncate text-neutral-600 dark:text-neutral-300">{label || url}</span>
        )}
      </div>
    );
  }

  const text = formatCellText(column, value);
  if (!text) return null;

  return (
    <div className="flex items-baseline gap-1.5 text-xs">
      <span className="shrink-0 text-neutral-400 dark:text-neutral-500">{column.name}:</span>
      <span
        className={
          column.type === 'longtext'
            ? 'line-clamp-2 min-w-0 text-neutral-600 dark:text-neutral-300'
            : 'min-w-0 truncate text-neutral-700 dark:text-neutral-200'
        }
      >
        {text}
      </span>
    </div>
  );
}

export function KanbanCard({
  row,
  titleColumn,
  secondaryColumns,
  currentColumnKey,
  moveTargets,
  readOnly,
  dragging,
  comments,
  onOpenRow,
  onMove,
  onDelete,
  onDragStart,
  onDragEnd,
  dropEdge = null,
  onDragOverCard,
  reorder,
  onReorder,
}: KanbanCardProps) {
  const { t } = useTranslation('tables');
  const title = cardTitleText(row, titleColumn, t('kanban.untitled'));
  const hasTitle = titleColumn ? !isEmptyCellValue(titleColumn, row.values[titleColumn.id] ?? null) : false;

  const rowCommentThreads: string[] = [];
  const rowCellComments = comments?.cells.get(row.id);
  if (rowCellComments) {
    for (const ids of rowCellComments.values()) rowCommentThreads.push(...ids);
  }

  return (
    <article
      data-testid="kanban-card"
      data-row-id={row.id}
      draggable={!readOnly}
      onDragStart={(event) => {
        if (readOnly) return;
        event.stopPropagation();
        // Firefox requires data on dataTransfer for native HTML5 drag to start.
        event.dataTransfer.setData('text/plain', row.id);
        event.dataTransfer.effectAllowed = 'move';
        onDragStart(row.id);
      }}
      onDragEnd={() => onDragEnd()}
      onDragOver={
        onDragOverCard
          ? (event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              onDragOverCard(row.id, event.clientY < rect.top + rect.height / 2 ? 'before' : 'after');
            }
          : undefined
      }
      onClick={() => {
        if (window.getSelection()?.toString()) return;
        onOpenRow(row.id);
      }}
      className={`group relative cursor-pointer rounded-lg border border-neutral-200 bg-white p-2.5 shadow-2xs transition-colors hover:border-neutral-300 dark:border-neutral-700 dark:bg-neutral-900 dark:hover:border-neutral-600 ${
        !readOnly ? 'active:cursor-grabbing' : ''
      } ${dragging ? 'opacity-40' : ''}`}
    >
      {dropEdge && (
        // Drawn in the gap between cards (gap-2), so nothing shifts under the pointer.
        <div
          aria-hidden
          data-testid="kanban-drop-indicator"
          className={`pointer-events-none absolute inset-x-0 h-0.5 rounded-full bg-blue-500 ${dropEdge === 'before' ? '-top-1.5' : '-bottom-1.5'}`}
        />
      )}
      <div className="flex items-start gap-1.5">
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onOpenRow(row.id);
          }}
          className={`min-w-0 flex-1 rounded text-left text-sm font-medium leading-snug outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
            hasTitle ? 'text-neutral-900 dark:text-neutral-100' : 'italic text-neutral-400 dark:text-neutral-500'
          }`}
        >
          <span className="line-clamp-2 break-words">{title}</span>
        </button>

        {!readOnly && (
          <div
            data-kanban-card-actions={row.id}
            className="shrink-0 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
            onClick={(event) => event.stopPropagation()}
          >
            <Menu
              align="right"
              className="w-auto"
              triggerLabel={t('kanban.cardActions', { title })}
              trigger={<MoreHorizontal size={14} />}
              triggerClassName="flex h-6 w-6 items-center justify-center rounded text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
            >
              {(close) => (
                <>
                  {reorder && reorder.sorted && (
                    <>
                      <MenuItem disabled onSelect={() => undefined}>
                        {t('kanban.clearSortToReorder')}
                      </MenuItem>
                      <div className="my-1 border-t border-neutral-200 dark:border-neutral-700" />
                    </>
                  )}
                  {reorder && !reorder.sorted && onReorder && (
                    <>
                      {(
                        [
                          ['moveUp', reorder.up, <ArrowUp key="i" size={13} />],
                          ['moveDown', reorder.down, <ArrowDown key="i" size={13} />],
                          ['moveToTop', reorder.top, <ArrowUpToLine key="i" size={13} />],
                          ['moveToBottom', reorder.bottom, <ArrowDownToLine key="i" size={13} />],
                        ] as const
                      ).map(([key, target, icon]) => (
                        <MenuItem
                          key={key}
                          disabled={target === null}
                          icon={icon}
                          onSelect={() => {
                            if (!target) return;
                            close();
                            onReorder(row, target);
                          }}
                        >
                          {t(`kanban.${key}`)}
                        </MenuItem>
                      ))}
                      <div className="my-1 border-t border-neutral-200 dark:border-neutral-700" />
                    </>
                  )}
                  <div className="px-2.5 py-1 text-[11px] font-medium text-neutral-400 dark:text-neutral-500">
                    {t('kanban.moveTo')}
                  </div>
                  <div className="max-h-60 overflow-y-auto">
                    {moveTargets.map((target) => {
                      const isCurrent = target.key === currentColumnKey;
                      return (
                        <MenuItem
                          key={target.key}
                          disabled={isCurrent}
                          icon={target.color ? <Swatch color={target.color} /> : undefined}
                          onSelect={() => {
                            close();
                            onMove(row, target, true);
                          }}
                        >
                          <span className="flex items-center gap-1.5">
                            <span className="truncate">{target.label}</span>
                            {isCurrent && <Check size={12} aria-hidden className="shrink-0 text-neutral-400" />}
                          </span>
                        </MenuItem>
                      );
                    })}
                  </div>
                  <div className="my-1 border-t border-neutral-200 dark:border-neutral-700" />
                  <MenuItem
                    icon={<SquareArrowOutUpRight size={13} />}
                    onSelect={() => {
                      close();
                      onOpenRow(row.id);
                    }}
                  >
                    {t('kanban.openDetails')}
                  </MenuItem>
                  <MenuItem
                    destructive
                    icon={<Trash2 size={13} />}
                    onSelect={() => {
                      close();
                      onDelete(row);
                    }}
                  >
                    {t('kanban.deleteCard')}
                  </MenuItem>
                </>
              )}
            </Menu>
          </div>
        )}
      </div>

      {secondaryColumns.length > 0 && (
        <div className="mt-2 flex flex-col gap-1">
          {secondaryColumns.map((column) => (
            <CardField
              key={column.id}
              column={column}
              value={(row.values[column.id] ?? null) as TableCellValue}
            />
          ))}
        </div>
      )}

      {rowCommentThreads.length > 0 && comments && (
        <div className="mt-2 flex justify-end">
          <button
            type="button"
            aria-label={comments.markerLabel(rowCommentThreads.length)}
            onClick={(event) => {
              event.stopPropagation();
              comments.onOpenThread(rowCommentThreads[0]!);
            }}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-neutral-500 hover:bg-neutral-100 hover:text-neutral-800 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
          >
            <MessageSquare size={11} aria-hidden />
            <span>{rowCommentThreads.length}</span>
          </button>
        </div>
      )}
    </article>
  );
}
