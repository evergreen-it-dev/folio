/**
 * Round 26 (DATA TABLES) — the SINGLE write path for a table's rows,
 * columns and views (spec §8: "Writing to a table whose collab room is open
 * is possible only through server-side application to the Y.Doc — writing
 * straight to the file past the room is forbidden ... This is an invariant,
 * not an implementation detail"). Every mutating function in this module funnels
 * through `applyPatch` below, and NOTHING ELSE in server/tables/routes.ts or
 * server/mcp.ts is allowed to call storage.writeTableDoc directly.
 *
 * Reads and the checks of a change use the state of an open room, and for a closed
 * table compare the snapshot with the file (collab.readTableForService).
 * Before a write, isLiveTable checks that the table is ready to be edited
 * through editTableDoc. For a closed table applyPatch first recovers
 * the unwritten changes.
 *
 * ## Integration with `collab.ts` (COLLAB-TABLES, landed)
 *
 * `collab.editTableDoc(id, patch)` accepts EITHER this module's `type`-
 * discriminated `TableDocPatch` (defined below) or the grid's own `kind`-
 * discriminated `TablePatch` — collab.ts deliberately keeps its own
 * structurally-identical copy of this module's `TableDocPatch` (see that
 * file's doc comment on why: importing this module's copy into collab.ts
 * would create a require cycle, since this module already imports
 * collab.ts). SERVER-TABLES (this file) owns the canonical declaration;
 * collab.ts's copy is expected to be kept in sync with it by hand.
 */
import { withSpaceWrite } from '../spaceWrites.js';
import fs from 'node:fs/promises';
import { badRequest, notFound, pageSaving } from '../errors.js';
import * as storage from '../storage.js';
import { readRepoTextFileOptional } from '../cluster/lateWrite.js';
import * as collab from '../collab.js';
import { translitSlug } from '../translit.js';
import {
  applyFilters,
  applySearch,
  applySort,
  checkCellLength,
  checkColumnCount,
  checkOptionCount,
  checkRowCount,
  checkViewCount,
  convertColumnType,
  convertMultipleToSingle,
  defaultCellValue,
  dumpTableYaml,
  encodeCell,
  generateRowId,
  gridToTableValues,
  inferColumns,
  moveRowInOrder,
  isKanbanGroupableColumn,
  isTableParseError,
  isTableYamlParseError,
  parseCsv,
  parseTableFile,
  parseTableYaml,
  parseTsv,
  serializeTableFile,
  stringifyCsv,
  stringifyTsv,
  tableToGrid,
  withFormulaQuote,
  type QueryContext,
} from '../../shared/tables/index.js';
import { TABLE_FILTER_TOO_LARGE, tableFilterFits } from '../../shared/contracts.js';
import type {
  PageMeta,
  RowMoveTarget,
  TableCellValue,
  TableColumn,
  TableDoc,
  TableRow,
  TableView,
} from '../../shared/contracts.js';

// ---------------------------------------------------------------------------
// The write-path patch contract — see the module doc comment above for why
// this exact shape and why it's what `collab.editTableDoc` is written
// against. Row/column/view ids are always minted HERE (service.ts), never
// inside collab.ts or storage.ts, so both write paths (collab-routed and
// direct-file) mint ids identically.
// ---------------------------------------------------------------------------

export type TableDocPatch =
  | { type: 'insertRows'; rows: TableRow[] }
  | { type: 'replaceRows'; rows: TableRow[] }
  | { type: 'updateRows'; rowIds: string[]; values: Record<string, TableCellValue> }
  /** Optional cell change and new place of one row, in one write (a Kanban move to another column and position). */
  | { type: 'moveRow'; rowId: string; target: RowMoveTarget; values?: Record<string, TableCellValue> }
  | { type: 'deleteRows'; rowIds: string[] }
  | { type: 'addColumn'; column: TableColumn }
  | { type: 'updateColumn'; columnId: string; column: Partial<Omit<TableColumn, 'id'>>; rowValues?: Record<string, TableCellValue> }
  | { type: 'deleteColumn'; columnId: string }
  | { type: 'addView'; view: TableView }
  | { type: 'updateView'; viewId: string; view: Partial<Omit<TableView, 'id'>> }
  | { type: 'deleteView'; viewId: string }
  /**
   * Full structural replace of columns+views+rows — the one patch used only
   * by a YAML "replace" import (spec §10: export -> import round-trips
   * byte-for-byte), which is a deliberate whole-schema restore, not an
   * incremental edit. A live collab room applying this drops any OTHER
   * user's concurrent structural change made in the same instant — accepted
   * for this one drastic operation the same way a page restore-to-sha
   * already overwrites a live doc's content wholesale (routes.ts's restore
   * handler, editDocBody's non-live branch).
   */
  | {
      type: 'replaceAll';
      columns: TableColumn[];
      views: TableView[];
      rows: TableRow[];
      /**
       * Round 26 follow-up (restore-to-sha): the prose above/below the table.
       * OPTIONAL because a YAML import legitimately carries no prose and must
       * leave whatever the page already had alone — `undefined` means "don't
       * touch", not "clear". A restore, unlike an import, DOES pass both:
       * restoring a revision has to bring back its text too, or the page comes
       * back with today's prose wrapped around an old table.
       */
      head?: string;
      tail?: string;
    };

/** Pure application of one patch to a plain TableDoc — the direct (non-collab) write path's own interpreter. collab.ts's CRDT-aware application is a SEPARATE implementation over Y.Doc structures, not a caller of this function (see module doc comment). */
export function applyTablePatch(doc: TableDoc, patch: TableDocPatch): TableDoc {
  switch (patch.type) {
    case 'insertRows':
      return { ...doc, rows: [...doc.rows, ...patch.rows] };
    case 'replaceRows':
      return { ...doc, rows: patch.rows };
    case 'updateRows': {
      const ids = new Set(patch.rowIds);
      return { ...doc, rows: doc.rows.map((r) => (ids.has(r.id) ? { ...r, values: { ...r.values, ...patch.values } } : r)) };
    }
    case 'moveRow': {
      const values = patch.values;
      const updated = values ? doc.rows.map((r) => (r.id === patch.rowId ? { ...r, values: { ...r.values, ...values } } : r)) : doc.rows;
      // An anchor deleted since the caller's read leaves the row where it is; the values still apply.
      return { ...doc, rows: [...moveRowInOrder(updated, patch.rowId, patch.target)] };
    }
    case 'deleteRows': {
      const ids = new Set(patch.rowIds);
      return { ...doc, rows: doc.rows.filter((r) => !ids.has(r.id)) };
    }
    case 'addColumn':
      return { ...doc, columns: [...doc.columns, patch.column] };
    case 'updateColumn': {
      const columns = doc.columns.map((c) => (c.id === patch.columnId ? ({ ...c, ...patch.column, id: c.id } as TableColumn) : c));
      const rowValues = patch.rowValues;
      const rows = rowValues
        ? doc.rows.map((r) => (Object.prototype.hasOwnProperty.call(rowValues, r.id) ? { ...r, values: { ...r.values, [patch.columnId]: rowValues[r.id] } } : r))
        : doc.rows;
      return { ...doc, columns, rows };
    }
    case 'deleteColumn': {
      const columns = doc.columns.filter((c) => c.id !== patch.columnId);
      const rows = doc.rows.map((r) => {
        const values = { ...r.values };
        delete values[patch.columnId];
        return { ...r, values };
      });
      const views = doc.views.map((v) => {
        const next: TableView = {
          ...v,
          columns: { ...v.columns, hidden: v.columns.hidden.filter((id) => id !== patch.columnId), order: v.columns.order.filter((id) => id !== patch.columnId) },
          sort: v.sort.filter((s) => s.column !== patch.columnId),
          filter: { ...v.filter, rules: v.filter.rules.filter((rule) => rule.column !== patch.columnId) },
        };
        if (next.groupBy === patch.columnId) delete next.groupBy;
        return next;
      });
      return { ...doc, columns, rows, views };
    }
    case 'addView':
      return { ...doc, views: [...doc.views, patch.view] };
    case 'updateView':
      return {
        ...doc,
        views: doc.views.map((v) => {
          if (v.id !== patch.viewId) return v;
          const next = { ...v, ...patch.view, id: v.id } as Record<string, unknown>;
          for (const [k, val] of Object.entries(next)) {
            if (val === undefined) delete next[k];
          }
          return next as TableView;
        }),
      };
    case 'deleteView':
      return { ...doc, views: doc.views.filter((v) => v.id !== patch.viewId) };
    case 'replaceAll':
      return {
        ...doc,
        columns: patch.columns,
        views: patch.views,
        rows: patch.rows,
        // `?? doc.x` — see the patch type: absent means "leave the prose alone"
        // (YAML import), not "clear it".
        head: patch.head ?? doc.head,
        tail: patch.tail ?? doc.tail,
      };
    default:
      return doc;
  }
}

/**
 * THE single write path (spec §8's invariant, quoted in the module doc
 * comment). `collab.isLiveTable` (not the coarser `isDocLive`) additionally
 * confirms the room's Y.Doc is a fully-seeded table — the exact
 * precondition `collab.editTableDoc` itself enforces (it throws otherwise,
 * per its own doc comment), so checking it here means this function never
 * calls editTableDoc in a state where it's documented to throw.
 */
async function applyPatch(pageId: string, patch: TableDocPatch): Promise<TableDoc> {
  storage.requireStorableValue(patch);
  // A room opening or closing would write its state over a direct file write: wait for it, then look again.
  if (!collab.isLiveTable(pageId)) await collab.roomSettled(pageId);
  if (collab.isLiveTable(pageId)) return collab.editTableDoc(pageId, patch);
  const { space } = await storage.requireEntry(pageId);
  return withSpaceWrite(space, async () => {
    // Recovery also reads the working tree and can reopen a room. Admit it before the first read.
    const release = collab.isLiveTable(pageId) ? undefined : await collab.recoverClosedTable(pageId);
    try {
      if (collab.isLiveTable(pageId)) return await collab.editTableDoc(pageId, patch);
      const { doc } = await storage.modifyClosedTable(pageId, (current) => {
        if (collab.isDocLive(pageId)) throw pageSaving();
        return applyTablePatch(current, patch);
      });
      return doc;
    } finally {
      await release?.();
    }
  });
}

async function loadDoc(pageId: string): Promise<TableDoc> {
  return collab.readTableForService(pageId);
}

function findColumn(doc: TableDoc, columnId: string): TableColumn {
  const col = doc.columns.find((c) => c.id === columnId);
  if (!col) throw notFound('column');
  return col;
}

function findView(doc: TableDoc, viewId: string): TableView {
  const view = doc.views.find((v) => v.id === viewId);
  if (!view) throw notFound('view');
  return view;
}

// ---------------------------------------------------------------------------
// Limits (spec §13) — enforced identically on both write paths, at the
// service layer, BEFORE the patch is built — collab.editTableDoc and the
// direct-file path both just apply whatever patch they're handed, so this is
// the one place these checks live.
// ---------------------------------------------------------------------------

function enforceHardLimit(check: { level: 'ok' | 'warn' | 'error'; message?: string }): void {
  if (check.level === 'error') throw badRequest(check.message ?? 'limit exceeded');
}

function checkCellLengths(columns: TableColumn[], values: Record<string, TableCellValue>): void {
  for (const col of columns) {
    if (!(col.id in values)) continue;
    const len = encodeCell(col, values[col.id] ?? null).length;
    enforceHardLimit(checkCellLength(len));
  }
}

// ---------------------------------------------------------------------------
// Read API
// ---------------------------------------------------------------------------

export interface TableSnapshot {
  meta: PageMeta;
  columns: TableColumn[];
  views: TableView[];
  rows: TableRow[];
}

export async function getTableSnapshot(pageId: string): Promise<TableSnapshot> {
  const [entry, doc] = await Promise.all([storage.requireEntry(pageId), loadDoc(pageId)]);
  return { meta: storage.toPageMeta(entry), columns: doc.columns, views: doc.views, rows: doc.rows };
}

/**
 * The table's whole file as markdown, live-room-aware like every other read
 * here. Exists because the generic page routes (`GET /api/pages/:id`, the
 * public `GET /api/share/:token`) hand a table's content back as `markdown`
 * on `PageDoc` — DEV-PLAN R26 is explicit that PageDoc is NOT extended for
 * tables: "the content of a table is markdown (.table.md), and through the
 * page endpoints it travels as markdown". Serializing the live doc (rather than
 * reading the file) is what makes an unsaved live edit visible to those
 * routes, exactly as collab.getLiveText does for a prose page.
 */
export async function readTableMarkdown(pageId: string): Promise<string> {
  const [entry, doc] = await Promise.all([storage.requireEntry(pageId), loadDoc(pageId)]);
  const prev = await readRepoTextFileOptional(entry.absPath);
  return storage.composeTableFile(doc, entry, prev);
}

/**
 * Restore-to-sha for a table (routes.ts's POST /api/pages/:id/restore/:sha).
 *
 * A table CANNOT go through `collab.editDocBody` the way a doc restore does:
 * that writes the prose Y.Text room, while a live table's room is the
 * structured Y.Doc — the write would land in the wrong place and the file
 * that got persisted afterwards would be whatever the structured doc still
 * held. So the raw revision is parsed and applied as one `replaceAll`
 * (prose included), which the CRDT applies BY KEY: rows/columns/views whose
 * ids survive the restore keep their identity instead of being destroyed and
 * recreated.
 *
 * `gitSync.getPageAtSha` already returns a table's file RAW (frontmatter
 * intact) rather than frontmatter-stripped — without that this would parse a
 * schema-less body and restore an empty table.
 */
export async function restoreTableFromMarkdown(pageId: string, raw: string): Promise<PageMeta> {
  const parsed = parseTableFile(raw);
  if (isTableParseError(parsed)) {
    throw badRequest(`this revision is not a valid data table file: ${parsed.message}`);
  }
  await applyPatch(pageId, {
    type: 'replaceAll',
    columns: parsed.columns,
    views: parsed.views,
    rows: parsed.rows,
    head: parsed.head,
    tail: parsed.tail,
  });
  return storage.toPageMeta(await storage.requireEntry(pageId));
}

export interface RowQueryParams {
  view?: string;
  q?: string;
  filter?: TableView['filter'];
  sort?: TableView['sort'];
  limit?: number;
  offset?: number;
  ctx?: QueryContext;
}

export interface RowQueryResult {
  rows: TableRow[];
  total: number;
  columns: TableColumn[];
}

/** GET /api/tables/:pageId/rows — spec §8. Uses shared/tables' applyFilters/applySort/applySearch directly (no server-side reimplementation, per the round's brief). */
export async function queryRows(pageId: string, params: RowQueryParams): Promise<RowQueryResult> {
  const doc = await loadDoc(pageId);
  let filter = params.filter;
  let sort = params.sort;
  if (params.view) {
    const view = findView(doc, params.view);
    filter = filter ?? view.filter;
    sort = sort ?? view.sort;
  }

  if (filter && !tableFilterFits(filter)) throw badRequest(TABLE_FILTER_TOO_LARGE); // a saved view may hold one
  let rows = applyFilters(doc.rows, doc.columns, filter, params.ctx);
  if (params.q) rows = applySearch(rows, doc.columns, params.q);
  rows = applySort(rows, doc.columns, sort);

  const total = rows.length;
  const offset = params.offset ?? 0;
  const sliced = params.limit != null ? rows.slice(offset, offset + params.limit) : rows.slice(offset);
  return { rows: sliced, total, columns: doc.columns };
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

function newRow(columns: TableColumn[], values: Record<string, TableCellValue>): TableRow {
  const out: Record<string, TableCellValue> = {};
  for (const col of columns) {
    out[col.id] = col.id in values ? values[col.id] : defaultCellValue(col);
  }
  return { id: generateRowId(), values: out };
}

export async function insertRows(pageId: string, inputs: Record<string, TableCellValue>[]): Promise<{ rows: TableRow[]; rowCountWarning?: string }> {
  const doc = await loadDoc(pageId);
  for (const input of inputs) checkCellLengths(doc.columns, input);
  const rows = inputs.map((input) => newRow(doc.columns, input));

  const rowCheck = checkRowCount(doc.rows.length + rows.length);
  enforceHardLimit(rowCheck);

  await applyPatch(pageId, { type: 'insertRows', rows });
  return { rows, rowCountWarning: rowCheck.level === 'warn' ? rowCheck.message : undefined };
}

export async function updateRowCells(pageId: string, rowId: string, values: Record<string, TableCellValue>): Promise<TableRow> {
  const doc = await loadDoc(pageId);
  const row = doc.rows.find((r) => r.id === rowId);
  if (!row) throw notFound('row');
  checkCellLengths(doc.columns, values);
  const next = await applyPatch(pageId, { type: 'updateRows', rowIds: [rowId], values });
  const updated = next.rows.find((r) => r.id === rowId);
  if (!updated) throw notFound('row');
  return updated;
}

/**
 * PATCH /api/tables/:pageId/rows/:rowId with `move` (and MCP folio_table_move_row):
 * places the row before/after another row or at either end of the table's
 * order, with an optional cell change in the same write. An anchor hidden by a
 * view's filter still counts: the order is the table's, not a view's.
 */
export async function moveRow(pageId: string, rowId: string, target: RowMoveTarget, values?: Record<string, TableCellValue>): Promise<TableRow> {
  const doc = await loadDoc(pageId);
  // Without an id column a closed table mints new row ids on every read, so an id given now names nothing stable.
  if (doc.meta.rowIds === 'none') throw badRequest('row reordering via API requires rowIds: "column"');
  if (!doc.rows.some((r) => r.id === rowId)) throw notFound('row');
  if (typeof target === 'object') {
    const anchor = 'before' in target ? target.before : target.after;
    if (anchor === rowId) throw badRequest('a row cannot be placed next to itself');
    if (!doc.rows.some((r) => r.id === anchor)) throw badRequest('unknown target row');
  }
  if (values) checkCellLengths(doc.columns, values);
  const next = await applyPatch(pageId, { type: 'moveRow', rowId, target, values });
  const moved = next.rows.find((r) => r.id === rowId);
  if (!moved) throw notFound('row');
  return moved;
}

export async function deleteRow(pageId: string, rowId: string): Promise<void> {
  const doc = await loadDoc(pageId);
  if (!doc.rows.some((r) => r.id === rowId)) throw notFound('row');
  await applyPatch(pageId, { type: 'deleteRows', rowIds: [rowId] });
}

export interface BulkRowsResult {
  affected: number;
}

/** POST /api/tables/:pageId/rows/bulk — spec §8. `values` present -> bulk update; absent -> bulk delete. */
export async function bulkRows(pageId: string, rowIds: string[], values?: Record<string, TableCellValue>): Promise<BulkRowsResult> {
  const doc = await loadDoc(pageId);
  const existing = new Set(doc.rows.map((r) => r.id));
  const targetIds = rowIds.filter((id) => existing.has(id));
  if (targetIds.length === 0) return { affected: 0 };

  if (values) {
    checkCellLengths(doc.columns, values);
    await applyPatch(pageId, { type: 'updateRows', rowIds: targetIds, values });
  } else {
    await applyPatch(pageId, { type: 'deleteRows', rowIds: targetIds });
  }
  return { affected: targetIds.length };
}

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

/** New column ids, spec §2.3: translit+slug of the name, `_2`/`_3`… on collision. Mirrors shared/tables/csv.ts's inferColumns slugifier (not exported from there — see this file's own header note in the round report on why this is a small, deliberate duplication rather than a shared/tables export). */
export function columnIdFromName(name: string, existing: Set<string>): string {
  let base = translitSlug(name).replace(/-/g, '_').replace(/^_+|_+$/g, '').slice(0, 32);
  if (base === '') base = 'col';
  let candidate = base;
  let n = 2;
  while (existing.has(candidate)) {
    const suffix = `_${n++}`;
    candidate = `${base.slice(0, Math.max(1, 32 - suffix.length))}${suffix}`;
  }
  return candidate;
}

export type NewColumnInput = Omit<TableColumn, 'id'> & { id?: string };

export async function addColumn(pageId: string, input: NewColumnInput): Promise<TableColumn> {
  const doc = await loadDoc(pageId);
  enforceHardLimit(checkColumnCount(doc.columns.length + 1));
  if (input.options) enforceHardLimit(checkOptionCount(input.options.length));

  const existingIds = new Set(doc.columns.map((c) => c.id));
  const id = input.id && !existingIds.has(input.id) ? input.id : columnIdFromName(input.name, existingIds);
  const column: TableColumn = { ...input, id };

  await applyPatch(pageId, { type: 'addColumn', column });
  return column;
}

export interface UpdateColumnResult {
  column: TableColumn;
  converted: number;
  cleared: number;
}

/**
 * PATCH /api/tables/:pageId/columns/:colId — spec §8: "changing the type of a
 * column returns a report of what was lost". A type change (or a multiple:true->false
 * narrowing) re-derives every row's value for this column through
 * convertColumnType/convertMultipleToSingle (shared/tables/values.ts) and
 * folds BOTH the column definition change and the resulting row values into
 * ONE patch, applied atomically — never two separate writes (which could
 * observably race a concurrent read between them).
 */
export async function updateColumn(pageId: string, columnId: string, patch: Partial<Omit<TableColumn, 'id'>>): Promise<UpdateColumnResult> {
  const doc = await loadDoc(pageId);
  const oldCol = findColumn(doc, columnId);
  if (patch.options) enforceHardLimit(checkOptionCount(patch.options.length));
  const newCol: TableColumn = { ...oldCol, ...patch, id: oldCol.id };

  const typeChanged = patch.type !== undefined && patch.type !== oldCol.type;
  const narrowedToSingle = patch.multiple === false && oldCol.multiple === true && !typeChanged;

  let rowValues: Record<string, TableCellValue> | undefined;
  let converted = 0;
  let cleared = 0;
  if (typeChanged || narrowedToSingle) {
    const values = doc.rows.map((r) => r.values[columnId] ?? null);
    const result = typeChanged ? convertColumnType(oldCol, newCol, values) : convertMultipleToSingle(values);
    converted = result.converted;
    cleared = result.cleared;
    rowValues = {};
    doc.rows.forEach((r, i) => {
      rowValues![r.id] = result.values[i];
    });
  }

  await applyPatch(pageId, { type: 'updateColumn', columnId, column: patch, rowValues });
  return { column: newCol, converted, cleared };
}

export async function deleteColumn(pageId: string, columnId: string): Promise<void> {
  const doc = await loadDoc(pageId);
  findColumn(doc, columnId); // 404 if unknown, before writing
  await applyPatch(pageId, { type: 'deleteColumn', columnId });
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export type NewViewInput = Omit<TableView, 'id'> & { id?: string };
export type UpdateViewPatch = Partial<Omit<TableView, 'id' | 'groupBy'>> & { groupBy?: string | null };

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  const out = { ...obj };
  for (const key of Object.keys(out)) {
    if (out[key] === undefined) delete out[key];
  }
  return out;
}

function validateKanbanGroupColumn(columns: readonly TableColumn[], groupBy: string | undefined): void {
  if (!groupBy) throw badRequest('groupBy is required for kanban layout');
  const col = columns.find((c) => c.id === groupBy);
  if (!col) throw badRequest(`unknown groupBy column "${groupBy}"`);
  if (!isKanbanGroupableColumn(col)) {
    throw badRequest(`column "${groupBy}" cannot be used for kanban groupBy (must be status or single select)`);
  }
}

function viewIdFromName(name: string, existing: Set<string>): string {
  let base = translitSlug(name) || 'view';
  if (!existing.has(base)) return base;
  let n = 2;
  let candidate = `${base}-${n}`;
  while (existing.has(candidate)) candidate = `${base}-${n++}`;
  return candidate;
}

export async function addView(pageId: string, input: NewViewInput): Promise<TableView> {
  const doc = await loadDoc(pageId);
  enforceHardLimit(checkViewCount(doc.views.length + 1));
  const normalized: NewViewInput = { ...input };
  if (normalized.layout === 'kanban') {
    validateKanbanGroupColumn(doc.columns, normalized.groupBy);
  } else {
    if (normalized.groupBy !== undefined) throw badRequest('groupBy is only valid for kanban layout');
    // Omit default table layout so untouched .table.md files get no extra keys.
    delete normalized.layout;
    delete normalized.groupBy;
  }
  const existingIds = new Set(doc.views.map((v) => v.id));
  const id = normalized.id && !existingIds.has(normalized.id) ? normalized.id : viewIdFromName(normalized.name, existingIds);
  const view: TableView = stripUndefined({ ...normalized, id } as Record<string, unknown>) as TableView;
  await applyPatch(pageId, { type: 'addView', view });
  return view;
}

export async function updateView(pageId: string, viewId: string, patch: UpdateViewPatch): Promise<TableView> {
  const doc = await loadDoc(pageId);
  const oldView = findView(doc, viewId);
  const normalizedPatch: Partial<Omit<TableView, 'id'>> = { ...patch, groupBy: patch.groupBy ?? undefined };
  if (!('groupBy' in patch)) delete normalizedPatch.groupBy;

  if ('layout' in patch || 'groupBy' in patch) {
    const clearingToTable = patch.layout === 'table' || ('layout' in patch && patch.layout === undefined);
    const nextLayout = 'layout' in patch ? patch.layout : oldView.layout;
    if (clearingToTable) {
      if ('groupBy' in patch && patch.groupBy !== null && patch.groupBy !== undefined) {
        throw badRequest('groupBy is only valid for kanban layout');
      }
      // Explicit undefined keys tell collab.ts applyViewFields to delete them from Y.Map.
      normalizedPatch.layout = undefined;
      normalizedPatch.groupBy = undefined;
    } else if (nextLayout === 'kanban') {
      const nextGroupBy = 'groupBy' in patch ? (patch.groupBy ?? undefined) : oldView.groupBy;
      validateKanbanGroupColumn(doc.columns, nextGroupBy);
      if ('groupBy' in patch) normalizedPatch.groupBy = nextGroupBy;
    } else if ('groupBy' in patch) {
      if (patch.groupBy !== null && patch.groupBy !== undefined) {
        throw badRequest('groupBy is only valid for kanban layout');
      }
      normalizedPatch.groupBy = undefined;
    }
  }

  const newView = stripUndefined({ ...oldView, ...normalizedPatch, id: oldView.id } as Record<string, unknown>) as TableView;
  await applyPatch(pageId, { type: 'updateView', viewId, view: normalizedPatch });
  return newView;
}

/** Spec §5: "The last view cannot be deleted." */
export async function deleteView(pageId: string, viewId: string): Promise<void> {
  const doc = await loadDoc(pageId);
  findView(doc, viewId); // 404 if unknown
  if (doc.views.length <= 1) throw badRequest('cannot delete the last view');
  await applyPatch(pageId, { type: 'deleteView', viewId });
}

// ---------------------------------------------------------------------------
// Export / import (spec §10)
// ---------------------------------------------------------------------------

export type ExportFormat = 'csv' | 'tsv' | 'md' | 'yaml' | 'json';

export interface ExportResult {
  contentType: string;
  filename: string;
  data: string;
}

/** GET /api/tables/:pageId/export — spec §10: exports what's VISIBLE (current view's filter/sort/column order, hidden columns dropped) unless scope=all. `includeId` mirrors the view's "Show service columns" toggle. */
export async function exportTable(
  pageId: string,
  opts: { format: ExportFormat; view?: string; scope?: 'view' | 'all'; includeId?: boolean; ctx?: QueryContext },
): Promise<ExportResult> {
  const doc = await loadDoc(pageId);
  const entry = await storage.requireEntry(pageId);
  const scope = opts.scope ?? (opts.view ? 'view' : 'all');

  let rows = doc.rows;
  let columns = doc.columns;
  if (scope === 'view' && opts.view) {
    const view = findView(doc, opts.view);
    if (!tableFilterFits(view.filter)) throw badRequest(TABLE_FILTER_TOO_LARGE);
    rows = applyFilters(rows, doc.columns, view.filter, opts.ctx);
    rows = applySort(rows, doc.columns, view.sort);
    const hidden = new Set(view.columns.hidden);
    const order = view.columns.order.length > 0 ? view.columns.order : doc.columns.map((c) => c.id);
    columns = order.map((id) => doc.columns.find((c) => c.id === id)).filter((c): c is TableColumn => c !== undefined && !hidden.has(c.id));
  }

  const stem = entry.title || 'table';
  switch (opts.format) {
    case 'csv': {
      const grid = tableToGrid(columns, rows, { includeId: opts.includeId });
      return { contentType: 'text/csv; charset=utf-8', filename: `${stem}.csv`, data: stringifyCsv(grid) };
    }
    case 'tsv': {
      const grid = tableToGrid(columns, rows, { includeId: opts.includeId });
      return { contentType: 'text/tab-separated-values; charset=utf-8', filename: `${stem}.tsv`, data: stringifyTsv(grid) };
    }
    case 'yaml': {
      const data = dumpTableYaml({ meta: doc.meta, columns, views: doc.views, rows });
      return { contentType: 'application/yaml; charset=utf-8', filename: `${stem}.yaml`, data };
    }
    case 'json': {
      const data = JSON.stringify({ meta: doc.meta, columns, views: doc.views, rows }, null, 2);
      return { contentType: 'application/json; charset=utf-8', filename: `${stem}.json`, data };
    }
    case 'md': {
      // The "flat" render — a normal GFM table of what's visible, for pasting into a doc (spec §10). No frontmatter, no folio:table markers — this is NOT the .table.md file itself.
      const header = `| ${columns.map((c) => c.name).join(' | ')} |`;
      const sep = `| ${columns.map(() => '---').join(' | ')} |`;
      const body = rows.map((r) => `| ${columns.map((c) => encodeCell(c, r.values[c.id] ?? null).replace(/\|/g, '\\|')).join(' | ')} |`);
      return { contentType: 'text/markdown; charset=utf-8', filename: `${stem}.md`, data: [header, sep, ...body].join('\n') };
    }
    default:
      throw badRequest(`unsupported export format: ${String(opts.format)}`);
  }
}

export interface ImportResult {
  imported: number;
  columns: TableColumn[];
}

/**
 * POST /api/tables/:pageId/import — spec §10. `mode: 'append'` adds rows
 * (existing schema kept); `mode: 'replace'` replaces every row but keeps the
 * schema too ("the modes append (add) and replace (replace the rows, keep the
 * schema)"). YAML is the one format that can also carry a full schema —
 * per spec it's the canonical round-trip format — so a YAML import additionally
 * REPLACES columns/views (never for csv/tsv, whose import is rows-only).
 */
export async function importTable(
  pageId: string,
  opts: { format: 'csv' | 'tsv' | 'yaml'; data: string; mode: 'append' | 'replace'; mapping?: Record<string, string> },
): Promise<ImportResult> {
  const doc = await loadDoc(pageId);

  if (opts.format === 'yaml') {
    const parsed = parseTableYaml(opts.data);
    if (isTableYamlParseError(parsed)) throw badRequest(`invalid table YAML: ${parsed.message}`);
    enforceHardLimit(checkRowCount(opts.mode === 'append' ? doc.rows.length + parsed.rows.length : parsed.rows.length));
    enforceHardLimit(checkColumnCount(parsed.columns.length));
    if (opts.mode === 'replace') {
      // Full structural replace: columns/views/rows all come from the import — a YAML
      // "replace" IS a full-schema restore (spec §10: "export -> import gives
      // byte for byte the same table"), routed through the SAME single write path as
      // every other mutation via the dedicated 'replaceAll' patch (see its doc comment
      // on TableDocPatch for the live-collab caveat).
      await applyPatch(pageId, { type: 'replaceAll', columns: parsed.columns, views: parsed.views, rows: parsed.rows });
      return { imported: parsed.rows.length, columns: parsed.columns };
    }
    await applyPatch(pageId, { type: 'insertRows', rows: parsed.rows });
    return { imported: parsed.rows.length, columns: doc.columns };
  }

  const grid = opts.format === 'csv' ? parseCsv(opts.data) : parseTsv(opts.data);
  if (grid.length === 0) return { imported: 0, columns: doc.columns };
  const [header, ...dataRows] = grid;
  enforceHardLimit(checkRowCount(opts.mode === 'append' ? doc.rows.length + dataRows.length : dataRows.length));
  // Positional alignment matters: `indexForColumn` must keep the HEADER INDEX
  // of each column, so an unmatched header cell doesn't shift every later
  // matched column's data left by one (gridToTableValues reads `raw[i]`
  // positionally — filtering `columns` and `dataRows` independently would
  // silently misalign whichever header cells don't match).
  const byId = new Map(doc.columns.map((c) => [c.id, c]));
  const byName = new Map([...doc.columns].reverse().map((c) => [c.name, c])); // of two equal names the first column counts
  const named = header.map((name) => {
    const mappedId = opts.mapping?.[name];
    return mappedId ? byId.get(mappedId) : byName.get(name);
  });
  // An export quotes a name such as `+/-`. The quoted name counts once, and not for a column that another header names.
  const taken = new Set(named);
  const byQuotedName = new Map([...doc.columns].reverse().filter((c) => !taken.has(c)).map((c) => [withFormulaQuote(c.name), c]));
  const indexForColumn = new Map<TableColumn, number>(); // a column named twice takes its last cell
  const seen = new Set<string>();
  header.forEach((name, i) => {
    const column = named[i] ?? (opts.mapping?.[name] || seen.has(name) ? undefined : byQuotedName.get(name));
    seen.add(name);
    if (column) indexForColumn.set(column, i);
  });
  if (indexForColumn.size === 0) throw badRequest("no matching columns to import into — provide `mapping` or match header names to the table's columns");
  const columns = [...indexForColumn.keys()];
  const matchedIndices = [...indexForColumn.values()];
  const alignedDataRows = dataRows.map((row) => matchedIndices.map((i) => row[i] ?? ''));

  const valuesList = gridToTableValues(columns, alignedDataRows);
  const rows = valuesList.map((values) => newRow(doc.columns, values));

  if (opts.mode === 'replace') {
    await applyPatch(pageId, { type: 'replaceRows', rows });
  } else {
    await applyPatch(pageId, { type: 'insertRows', rows });
  }
  return { imported: rows.length, columns: doc.columns };
}

/** POST /api/tables/:pageId/infer — spec §8/§10.1: type preview for a paste, no write. */
export function inferImportColumns(grid: string[][], opts: { hasHeader?: boolean } = {}): TableColumn[] {
  enforceHardLimit(checkColumnCount(grid[0]?.length ?? 0));
  enforceHardLimit(checkRowCount(grid.length - (opts.hasHeader === false ? 0 : 1)));
  return inferColumns(grid, opts);
}

// ---------------------------------------------------------------------------
// Table creation (used by the MCP folio_table_create tool; REST creation
// reuses the generic POST /api/pages with kind:'table', per spec §8)
// ---------------------------------------------------------------------------

export async function createTable(space: string, parentPath: string, title: string, columns?: TableColumn[], language?: string): Promise<PageMeta> {
  return storage.createPage({ space, parentPath, title, kind: 'table', columns }, undefined, language);
}
