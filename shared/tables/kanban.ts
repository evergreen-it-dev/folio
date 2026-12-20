import type { TableCellValue, TableColumn, TableRow } from '../contracts.js';

type OptionColor = NonNullable<NonNullable<TableColumn['options']>[number]['color']>;

export type KanbanColumnGroup =
  | {
      kind: 'option';
      key: string;
      value: string;
      color: OptionColor;
      description?: string;
      rows: TableRow[];
    }
  | {
      kind: 'empty';
      key: 'empty';
      value: null;
      rows: TableRow[];
    }
  | {
      kind: 'outOfList';
      key: string;
      value: string;
      rows: TableRow[];
    };

/** v1 Kanban grouping supports `status` and single `select` columns only. */
export function isKanbanGroupableColumn(column: TableColumn): boolean {
  return column.type === 'status' || (column.type === 'select' && column.multiple !== true);
}

/** First `status` column, else first single `select` column. */
export function defaultKanbanGroupColumn(columns: readonly TableColumn[]): TableColumn | undefined {
  return (
    columns.find((c) => c.type === 'status') ??
    columns.find((c) => c.type === 'select' && c.multiple !== true)
  );
}

/**
 * First visible `text` column; fallback to first visible column other than the
 * grouping column, else first visible column.
 */
export function pickKanbanTitleColumn(
  visibleColumns: readonly TableColumn[],
  groupByColumnId: string,
): TableColumn | undefined {
  return (
    visibleColumns.find((c) => c.type === 'text' && c.id !== groupByColumnId) ??
    visibleColumns.find((c) => c.id !== groupByColumnId) ??
    visibleColumns[0]
  );
}

function normalizeGroupValue(raw: TableCellValue | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) {
    const first = raw.find((item) => typeof item === 'string' && item.trim() !== '');
    return first ?? null;
  }
  const text = String(raw);
  return text === '' ? null : text;
}

/**
 * Partitions already-filtered/sorted rows into Kanban columns:
 * 1. Declared options in column order (empty options stay visible as drop targets).
 * 2. The "No value" (`null`) column, always present as a drop target.
 * 3. Distinct out-of-list values in first-seen row order so no card disappears.
 */
export function groupRowsForKanban(
  rows: readonly TableRow[],
  column: TableColumn,
): KanbanColumnGroup[] {
  const optionGroups = new Map<string, Extract<KanbanColumnGroup, { kind: 'option' }>>();
  const orderedOptions: Extract<KanbanColumnGroup, { kind: 'option' }>[] = [];

  for (const opt of column.options ?? []) {
    if (optionGroups.has(opt.value)) continue;
    const group: Extract<KanbanColumnGroup, { kind: 'option' }> = {
      kind: 'option',
      key: `opt:${opt.value}`,
      value: opt.value,
      color: opt.color ?? 'gray',
      description: opt.description,
      rows: [],
    };
    optionGroups.set(opt.value, group);
    orderedOptions.push(group);
  }

  const emptyGroup: Extract<KanbanColumnGroup, { kind: 'empty' }> = {
    kind: 'empty',
    key: 'empty',
    value: null,
    rows: [],
  };

  const outOfListMap = new Map<string, Extract<KanbanColumnGroup, { kind: 'outOfList' }>>();
  const outOfListGroups: Extract<KanbanColumnGroup, { kind: 'outOfList' }>[] = [];

  for (const row of rows) {
    const val = normalizeGroupValue(row.values[column.id]);
    if (val === null) {
      emptyGroup.rows.push(row);
      continue;
    }
    const declared = optionGroups.get(val);
    if (declared) {
      declared.rows.push(row);
      continue;
    }
    let other = outOfListMap.get(val);
    if (!other) {
      other = {
        kind: 'outOfList',
        key: `other:${val}`,
        value: val,
        rows: [],
      };
      outOfListMap.set(val, other);
      outOfListGroups.push(other);
    }
    other.rows.push(row);
  }

  return [...orderedOptions, emptyGroup, ...outOfListGroups];
}
