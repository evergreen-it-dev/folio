/**
 * Round 26 (DATA TABLES) — filter / sort / search engine, spec §3 and §5
 * (docs/spec-tables.md). Pure, no IO. This is the ONE implementation the
 * server imports for `GET /rows` and MCP's `folio_table_query`, and later
 * the client for its local "quick filter" — the spec is explicit that a
 * second implementation on either side is a guaranteed drift bug, so
 * nothing here may depend on fs/db/React.
 *
 * Normative details called out in the brief:
 * - select/status sort by OPTION ORDER (`col.options[].value` index), not
 *   alphabetically;
 * - empty values always sort last, in both asc and desc;
 * - search is case- and diacritic-insensitive, and must handle uk text
 *   where the "same" letter can arrive precomposed or decomposed (e.g. Cyrillic
 *   letters with a breve or a diaeresis vs their base letter + combining mark) — handled via NFD
 *   normalization + stripping combining marks, which folds both forms to the
 *   same comparison key;
 * - dates compare as ISO strings (lexicographic order == chronological order
 *   for ISO 8601, so no Date parsing is needed for ordering).
 */
import { z } from 'zod';
import {
  tableFilterFits,
  tableFilterRuleSchema,
  type TableCellValue,
  type TableColumn,
  type TableRow,
  type TableView,
} from '../contracts.js';
import { encodeCell, isEmptyCellValue, parseLinkValue } from './values.js';

export type TableFilterRule = z.infer<typeof tableFilterRuleSchema>;
export type TableFilter = TableView['filter'];
export type TableSort = TableView['sort'];

/** Inputs a pure function can't otherwise know: "now" and "who's asking" (for today/this_week/last_n_days/is_me). */
export interface QueryContext {
  now?: Date;
  currentUser?: string;
}

// ---------- search text normalization ----------

/** Lowercase + NFD + strip combining marks, so precomposed and decomposed forms of the same letter compare equal. */
function normalizeSearchText(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

// ---------- label extraction (for is_any_of / is_none_of / has_all / has_any / contains) ----------

function toLabelArray(value: TableCellValue): string[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value;
  return [String(value)];
}

// ---------- ordering ----------

function optionOrderIndex(col: TableColumn, label: string): number {
  const options = col.options ?? [];
  const idx = options.findIndex((o) => o.value === label);
  return idx === -1 ? options.length : idx; // out-of-list labels sort after known options
}

function compareLinkForOrder(a: TableCellValue, b: TableCellValue): number {
  const la = parseLinkValue(a == null ? '' : String(a));
  const lb = parseLinkValue(b == null ? '' : String(b));
  const ka = (la?.caption ?? la?.url ?? '').toString();
  const kb = (lb?.caption ?? lb?.url ?? '').toString();
  return ka.localeCompare(kb);
}

/** Compares two NON-EMPTY values of the same column for ordering. Empty-handling lives in applySort. */
function compareForOrder(col: TableColumn, a: TableCellValue, b: TableCellValue): number {
  switch (col.type) {
    case 'number':
      return (a as number) - (b as number);
    case 'date': {
      const sa = String(a);
      const sb = String(b);
      return sa < sb ? -1 : sa > sb ? 1 : 0; // ISO strings compare chronologically
    }
    case 'checkbox':
      return a === b ? 0 : a ? 1 : -1; // false < true
    case 'select':
    case 'status': {
      if (col.multiple) {
        const la = Array.isArray(a) ? a : [];
        const lb = Array.isArray(b) ? b : [];
        const ia = la.length ? Math.min(...la.map((l) => optionOrderIndex(col, l))) : Number.MAX_SAFE_INTEGER;
        const ib = lb.length ? Math.min(...lb.map((l) => optionOrderIndex(col, l))) : Number.MAX_SAFE_INTEGER;
        return ia - ib;
      }
      return optionOrderIndex(col, String(a)) - optionOrderIndex(col, String(b));
    }
    case 'link':
      return compareLinkForOrder(a, b);
    default: {
      const sa = col.multiple && Array.isArray(a) ? encodeCell(col, a) : String(a);
      const sb = col.multiple && Array.isArray(b) ? encodeCell(col, b) : String(b);
      return sa.localeCompare(sb);
    }
  }
}

export function applySort(rows: TableRow[], cols: TableColumn[], sort: TableSort | undefined): TableRow[] {
  if (!sort || sort.length === 0) return rows;
  const colMap = new Map(cols.map((c) => [c.id, c]));
  const seen = new Set<string>(); // a second key for the same column decides nothing
  const withKeys = sort.map((s) => ({ ...s, col: colMap.get(s.column) })).filter((s) => s.col && !seen.has(s.column) && seen.add(s.column));
  if (withKeys.length === 0) return rows;

  const out = [...rows];
  out.sort((ra, rb) => {
    for (const s of withKeys) {
      const col = s.col as TableColumn;
      const va = ra.values[col.id] ?? null;
      const vb = rb.values[col.id] ?? null;
      const ea = isEmptyCellValue(col, va);
      const eb = isEmptyCellValue(col, vb);
      if (ea && eb) continue;
      if (ea) return 1; // empty always sorts last, regardless of dir
      if (eb) return -1;
      const cmp = compareForOrder(col, va, vb);
      if (cmp !== 0) return s.dir === 'asc' ? cmp : -cmp;
    }
    return 0;
  });
  return out;
}

// ---------- filtering ----------

function dateOnly(iso: string): string {
  return iso.slice(0, 10);
}

function utcDateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Monday..Sunday (UTC) range containing `now`, as ISO date-only strings. */
function isoWeekRange(now: Date): [string, string] {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dow = d.getUTCDay() || 7; // Mon=1..Sun=7
  d.setUTCDate(d.getUTCDate() - dow + 1);
  const start = utcDateOnly(d);
  const endD = new Date(d);
  endD.setUTCDate(d.getUTCDate() + 6);
  return [start, utcDateOnly(endD)];
}

function lastNDaysRange(now: Date, n: number): [string, string] {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(end);
  // Clamp to finite bounds (~100 years) so invalid saved filter values never produce an invalid Date.
  const days = Number.isFinite(n) ? Math.min(Math.max(1, Math.floor(n)), 36_500) : 1;
  start.setUTCDate(end.getUTCDate() - (days - 1));
  return [utcDateOnly(start), utcDateOnly(end)];
}

/** The value of a rule as evaluateRule compares it. Made once for each filter, not again for every row. */
function ruleOperand(col: TableColumn | undefined, { operator, value }: TableFilterRule): unknown {
  if (!col) return undefined;
  switch (operator) {
    case 'is':
    case 'is_not':
      if (col.type === 'checkbox' || col.type === 'number') return value;
      if (col.multiple) return new Set(Array.isArray(value) ? value.map(String) : []);
      return normalizeSearchText(String(value ?? ''));
    case 'contains':
    case 'not_contains':
    case 'starts_with':
      return normalizeSearchText(String(value ?? ''));
    case 'gt':
    case 'lt':
    case 'gte':
    case 'lte':
      return col.type === 'number' ? Number(value) : String(value ?? '');
    case 'between':
      return (Array.isArray(value) ? value.slice(0, 2) : []).map((v: unknown) => (v == null ? null : col.type === 'number' ? Number(v) : String(v)));
    case 'is_any_of':
    case 'is_none_of':
    case 'has_all':
    case 'has_any':
      return new Set(Array.isArray(value) ? value.map(String) : []);
    case 'last_n_days':
      return Number(value ?? 0);
    default:
      return value;
  }
}

function evaluateRule(row: TableRow, col: TableColumn | undefined, rule: TableFilterRule, operand: unknown, ctx: Required<QueryContext>): boolean {
  if (!col) return false;
  const value = row.values[col.id] ?? null;

  switch (rule.operator) {
    case 'is_empty':
      return isEmptyCellValue(col, value);
    case 'is_not_empty':
      return !isEmptyCellValue(col, value);
    case 'is_checked':
      return value === true;
    case 'is_unchecked':
      return value !== true;
    case 'is_me': {
      const labels = toLabelArray(value).map((l) => (l.startsWith('@') ? l.slice(1) : l));
      return ctx.currentUser != null && labels.includes(ctx.currentUser);
    }
    case 'today': {
      if (isEmptyCellValue(col, value)) return false;
      return dateOnly(String(value)) === utcDateOnly(ctx.now);
    }
    case 'this_week': {
      if (isEmptyCellValue(col, value)) return false;
      const [start, end] = isoWeekRange(ctx.now);
      const d = dateOnly(String(value));
      return d >= start && d <= end;
    }
    case 'last_n_days': {
      if (isEmptyCellValue(col, value)) return false;
      const [start, end] = lastNDaysRange(ctx.now, operand as number);
      const d = dateOnly(String(value));
      return d >= start && d <= end;
    }
    case 'is':
    case 'is_not': {
      let equal: boolean;
      if (col.type === 'checkbox') equal = value === operand;
      else if (col.type === 'number') equal = typeof value === 'number' && value === operand;
      else if (col.multiple) {
        const a = new Set(toLabelArray(value));
        const b = operand as Set<string>;
        equal = a.size === b.size && [...a].every((v) => b.has(v));
      } else {
        equal = normalizeSearchText(String(value ?? '')) === operand;
      }
      return rule.operator === 'is' ? equal : !equal;
    }
    case 'contains':
    case 'not_contains': {
      const haystack = normalizeSearchText(encodeCell(col, value));
      const needle = operand as string;
      const has = needle.length > 0 && haystack.includes(needle);
      return rule.operator === 'contains' ? has : !has;
    }
    case 'starts_with': {
      const haystack = normalizeSearchText(encodeCell(col, value));
      return haystack.startsWith(operand as string);
    }
    case 'gt':
    case 'lt':
    case 'gte':
    case 'lte': {
      if (isEmptyCellValue(col, value)) return false;
      const cmp = col.type === 'number' ? (value as number) - (operand as number) : compareForOrder(col, value, operand as string);
      if (rule.operator === 'gt') return cmp > 0;
      if (rule.operator === 'lt') return cmp < 0;
      if (rule.operator === 'gte') return cmp >= 0;
      return cmp <= 0;
    }
    case 'between': {
      if (isEmptyCellValue(col, value)) return false;
      const [lo, hi] = operand as Array<string | number | null>;
      const v = col.type === 'number' ? (value as number) : String(value);
      return (lo == null || v >= lo) && (hi == null || v <= hi);
    }
    case 'is_any_of':
    case 'has_any':
      return toLabelArray(value).some((l) => (operand as Set<string>).has(l));
    case 'is_none_of':
      return !toLabelArray(value).some((l) => (operand as Set<string>).has(l));
    case 'has_all': {
      const labels = new Set(toLabelArray(value));
      const wanted = operand as Set<string>;
      return wanted.size <= labels.size && [...wanted].every((w) => labels.has(w));
    }
    default:
      return false;
  }
}

export function applyFilters(
  rows: TableRow[],
  cols: TableColumn[],
  filter: TableFilter | undefined,
  ctx: QueryContext = {},
): TableRow[] {
  if (!filter || filter.rules.length === 0) return rows;
  if (!tableFilterFits(filter)) return []; // a saved view: never more rows than its filter lets through
  const colMap = new Map(cols.map((c) => [c.id, c]));
  const fullCtx: Required<QueryContext> = { now: ctx.now ?? new Date(), currentUser: ctx.currentUser ?? '' };
  const rules = filter.rules.map((rule) => ({ rule, col: colMap.get(rule.column), operand: ruleOperand(colMap.get(rule.column), rule) }));
  return rows.filter((row) => {
    const matches = ({ rule, col, operand }: (typeof rules)[number]) => evaluateRule(row, col, rule, operand, fullCtx);
    return filter.op === 'or' ? rules.some(matches) : rules.every(matches);
  });
}

// ---------- search ----------

/**
 * Case- and diacritic-insensitive substring search across every column's
 * text representation (spec §5: text/select/status/user/link columns, plus
 * numbers "compared as text" — extended here to all types, since excluding
 * e.g. dates from a "search everything" box would surprise users and the
 * spec doesn't call for excluding them).
 */
export function applySearch(rows: TableRow[], cols: TableColumn[], q: string): TableRow[] {
  const needle = normalizeSearchText(q.trim());
  if (needle.length === 0) return rows;
  return rows.filter((row) =>
    cols.some((col) => normalizeSearchText(encodeCell(col, row.values[col.id] ?? null)).includes(needle)),
  );
}
