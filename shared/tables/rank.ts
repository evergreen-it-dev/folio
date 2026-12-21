/**
 * Manual row order of a data table in its live room.
 *
 * Each row's Y.Map carries a fractional key under `$rank`; the room's order is
 * the rows sorted by that key (canonicalRowOrder), and the file keeps only the
 * resulting line order. Moving a row rewrites its own key and nothing else, so
 * a concurrent cell edit, a concurrent move of another row or an Undo never
 * loses data (Yjs has no Y.Array move: the old clone-delete-reinsert did).
 *
 * Keys use the base-62 scheme of the `fractional-indexing` package (the same
 * alphabet and integer head as server/boardOrder.ts). A key made by an
 * interactive move or insert also ends in a suffix unique to the operation
 * (encodeOpSuffix), so two peers dropping into one gap, or an Undo that puts a
 * row back into a gap someone has since used, never produce equal keys.
 *
 * Shared by the browser (web/src/tables/collab/ydoc.ts) and the server
 * (server/collab.ts); the Y.Doc helpers at the bottom take structural types so
 * both Yjs copies the server loads pass through them.
 */
import type { RowMoveTarget } from '../contracts.js';

/** Reserved Y.Map key; column ids match /^[a-z0-9_]{1,32}$/ and can never collide with it. */
export const ROW_RANK_KEY = '$rank';
/** Longer keys are treated as unranked, which bounds the cost of a hostile or corrupted `$rank`. */
export const RANK_MAX_VALID_LENGTH = 256;
/** On an outside file edit, ranks longer than this are not kept as anchors, so long keys get compacted. */
export const RANK_RECONCILE_ANCHOR_LIMIT = 64;

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const SUFFIX_DIGITS = DIGITS.slice(1);
const ZERO = DIGITS[0];
const LAST = DIGITS[DIGITS.length - 1];
/** No key sorts below this integer part, so it is never a key on its own. */
export const SMALLEST_INTEGER = `A${ZERO.repeat(26)}`;

export class RankError extends Error {}

function integerLength(head: string): number {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 97 + 2;
  if (head >= 'A' && head <= 'Z') return 90 - head.charCodeAt(0) + 2;
  return 0;
}

function isDigit(c: string): boolean {
  return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
}

export function isValidRank(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 2 || value.length > RANK_MAX_VALID_LENGTH) return false;
  if (value === SMALLEST_INTEGER) return false;
  const n = integerLength(value[0]);
  if (n === 0 || n > value.length) return false;
  for (let i = 1; i < value.length; i++) if (!isDigit(value[i])) return false;
  return !(value.length > n && value[value.length - 1] === ZERO);
}

/** Code-unit order; localeCompare would disagree between peers and with the keys' own math. */
export function compareRank(a: string, b: string): -1 | 0 | 1 {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Key arithmetic (callers pass valid keys, a < b)
// ---------------------------------------------------------------------------

function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while ((a[n] ?? ZERO) === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const digitA = a ? DIGITS.indexOf(a[0]) : 0;
  const digitB = b !== null ? DIGITS.indexOf(b[0]) : DIGITS.length;
  if (digitB - digitA > 1) return DIGITS[Math.round(0.5 * (digitA + digitB))];
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[digitA] + midpoint(a.slice(1), null);
}

function integerPart(key: string): string {
  return key.slice(0, integerLength(key[0]));
}

function incrementInteger(x: string): string | null {
  const head = x[0];
  const digits = x.slice(1).split('');
  let carry = true;
  for (let i = digits.length - 1; carry && i >= 0; i--) {
    const d = DIGITS.indexOf(digits[i]) + 1;
    if (d === DIGITS.length) digits[i] = ZERO;
    else {
      digits[i] = DIGITS[d];
      carry = false;
    }
  }
  if (!carry) return head + digits.join('');
  if (head === 'Z') return `a${ZERO}`;
  if (head === 'z') return null;
  const next = String.fromCharCode(head.charCodeAt(0) + 1);
  if (next > 'a') digits.push(ZERO);
  else digits.pop();
  return next + digits.join('');
}

function decrementInteger(x: string): string | null {
  const head = x[0];
  const digits = x.slice(1).split('');
  let borrow = true;
  for (let i = digits.length - 1; borrow && i >= 0; i--) {
    const d = DIGITS.indexOf(digits[i]) - 1;
    if (d === -1) digits[i] = LAST;
    else {
      digits[i] = DIGITS[d];
      borrow = false;
    }
  }
  if (!borrow) return head + digits.join('');
  if (head === 'a') return `Z${LAST}`;
  if (head === 'A') return null;
  const next = String.fromCharCode(head.charCodeAt(0) - 1);
  if (next < 'Z') digits.push(LAST);
  else digits.pop();
  return next + digits.join('');
}

function rawKeyBetween(a: string | null, b: string | null): string {
  if (a === null) {
    if (b === null) return `a${ZERO}`;
    const ib = integerPart(b);
    if (ib === SMALLEST_INTEGER) return ib + midpoint('', b.slice(ib.length));
    if (ib < b) return ib;
    const res = decrementInteger(ib);
    if (res === null) throw new RankError('no key below');
    // The smallest integer is not a key: give it a fraction, still below b.
    return res === SMALLEST_INTEGER ? `${res}V` : res;
  }
  const ia = integerPart(a);
  if (b === null) {
    const next = incrementInteger(ia);
    return next === null ? ia + midpoint(a.slice(ia.length), null) : next;
  }
  const ib = integerPart(b);
  if (ia === ib) return ia + midpoint(a.slice(ia.length), b.slice(ib.length));
  const next = incrementInteger(ia);
  if (next === null) throw new RankError('no key between');
  return next < b ? next : ia + midpoint(a.slice(ia.length), null);
}

function rawNKeysBetween(a: string | null, b: string | null, n: number): string[] {
  if (n === 0) return [];
  if (n === 1) return [rawKeyBetween(a, b)];
  if (b === null) {
    const out = [rawKeyBetween(a, null)];
    while (out.length < n) out.push(rawKeyBetween(out[out.length - 1], null));
    return out;
  }
  if (a === null) {
    const out = [rawKeyBetween(null, b)];
    while (out.length < n) out.push(rawKeyBetween(null, out[out.length - 1]));
    return out.reverse();
  }
  const mid = Math.floor(n / 2);
  const c = rawKeyBetween(a, b);
  return [...rawNKeysBetween(a, c, mid), c, ...rawNKeysBetween(c, b, n - mid - 1)];
}

/**
 * `base + suffix`, kept below `hi`: when `base` is a prefix of `hi` any suffix
 * would overshoot it, so `base` is first bisected towards `lo` (a strict prefix
 * is shorter, so this ends within base.length steps).
 */
function applySafeSuffix(lo: string | null, base: string, hi: string | null, suffix: string): string {
  let b = base;
  while (hi !== null && hi.startsWith(b)) b = rawKeyBetween(lo, b);
  return b + suffix;
}

function checkBounds(a: string | null, b: string | null): void {
  if (a !== null && !isValidRank(a)) throw new RankError(`invalid lower key ${JSON.stringify(a)}`);
  if (b !== null && !isValidRank(b)) throw new RankError(`invalid upper key ${JSON.stringify(b)}`);
  if (a !== null && b !== null && a >= b) throw new RankError('lower key is not below upper key');
}

function checkSuffix(suffix: string | undefined): void {
  if (suffix === undefined) return;
  if (suffix.length === 0 || [...suffix].some((c) => !SUFFIX_DIGITS.includes(c))) throw new RankError('invalid suffix');
}

/** Throws RankError when a key would be invalid (in particular longer than RANK_MAX_VALID_LENGTH). */
export function generateNKeysBetween(a: string | null, b: string | null, count: number, opts: { suffix?: string } = {}): string[] {
  checkBounds(a, b);
  checkSuffix(opts.suffix);
  const bases = rawNKeysBetween(a, b, count);
  const out: string[] = [];
  for (let i = 0; i < bases.length; i++) {
    const lo = i === 0 ? a : out[i - 1];
    const hi = i + 1 < count ? bases[i + 1] : b;
    out.push(opts.suffix === undefined ? bases[i] : applySafeSuffix(lo, bases[i], hi, opts.suffix));
  }
  let prev = a;
  for (const key of out) {
    if (!isValidRank(key) || (prev !== null && prev >= key)) throw new RankError(`cannot place a key between ${a} and ${b}`);
    prev = key;
  }
  if (b !== null && prev !== null && prev >= b) throw new RankError(`cannot place a key between ${a} and ${b}`);
  return out;
}

export function generateKeyBetween(a: string | null, b: string | null, opts: { suffix?: string } = {}): string {
  return generateNKeysBetween(a, b, 1, opts)[0];
}

// ---------------------------------------------------------------------------
// Operation-unique suffix
// ---------------------------------------------------------------------------

/** Invertible 32-bit mix (lowbias32): distinct client ids stay distinct, nearby ones stop sharing a prefix. */
export function mix32(x: number): number {
  let h = x >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

function base61(n: number, width: number): string {
  let out = '';
  let v = n;
  do {
    out = SUFFIX_DIGITS[v % 61] + out;
    v = Math.floor(v / 61);
  } while (v > 0);
  return out.padStart(width, SUFFIX_DIGITS[0]);
}

/** Six characters for the client (61^6 > 2^32) and the shortest form of the sequence; never contains '0'. */
export function encodeOpSuffix(clientId: number, seq: number): string {
  if (!Number.isInteger(clientId) || clientId < 0 || clientId > 0xffffffff) throw new RankError('clientId must be a uint32');
  if (!Number.isSafeInteger(seq) || seq < 0) throw new RankError('seq must be a non-negative integer');
  return base61(mix32(clientId), 6) + base61(seq, 1);
}

const LONGEST_SUFFIX = encodeOpSuffix(0xffffffff, Number.MAX_SAFE_INTEGER);

const rankSeqs = new WeakMap<object, number>();

/** 1, 2, 3, … per document: never repeats, even across undo/redo into the same gap. */
export function nextRankSeq(owner: object): number {
  const next = (rankSeqs.get(owner) ?? 0) + 1;
  rankSeqs.set(owner, next);
  return next;
}

// ---------------------------------------------------------------------------
// Order
// ---------------------------------------------------------------------------

/**
 * The one order every reader uses: ranked rows by key, then id, then array
 * position; unranked rows after them in array position (a room from before
 * ranks existed reads exactly as it did).
 */
export function canonicalRowOrder<T extends { id: string; rank: unknown; index: number }>(entries: readonly T[]): T[] {
  // Validity once per row, not per comparison: this runs on every read of a 20,000-row table.
  const keyed = entries.map((entry) => ({ entry, rank: isValidRank(entry.rank) ? entry.rank : null }));
  keyed.sort((x, y) => {
    if ((x.rank === null) !== (y.rank === null)) return x.rank === null ? 1 : -1;
    if (x.rank !== null && y.rank !== null) {
      const byRank = compareRank(x.rank, y.rank);
      if (byRank !== 0) return byRank;
      if (x.entry.id !== y.entry.id) return x.entry.id < y.entry.id ? -1 : 1;
    }
    return x.entry.index - y.entry.index;
  });
  return keyed.map((k) => k.entry);
}

/** Neighbour indexes (-1 / length for an open end) of a move target in `others`; null when the anchor is gone. */
function targetGap(others: readonly { id: string }[], target: RowMoveTarget): [number, number] | null {
  if (target === 'start') return [-1, 0];
  if (target === 'end') return [others.length - 1, others.length];
  const anchor = 'before' in target ? target.before : target.after;
  const idx = others.findIndex((r) => r.id === anchor);
  if (idx === -1) return null;
  return 'before' in target ? [idx - 1, idx] : [idx, idx + 1];
}

/**
 * Plain-array move for the paths without a Y.Doc (a closed table, the local
 * reducer). Returns `rows` itself when the row or its anchor is missing.
 */
export function moveRowInOrder<T extends { id: string }>(rows: readonly T[], id: string, target: RowMoveTarget): readonly T[] {
  const moved = rows.find((r) => r.id === id);
  if (!moved) return rows;
  const others = rows.filter((r) => r !== moved);
  const gap = targetGap(others, target);
  if (!gap) return rows;
  return [...others.slice(0, gap[1]), moved, ...others.slice(gap[1])];
}

// ---------------------------------------------------------------------------
// Y.Doc rows (structural: works for either Yjs copy)
// ---------------------------------------------------------------------------

export interface RankRowMap {
  get(key: string): unknown;
  set(key: string, value: string): unknown;
}
export interface RankRowList {
  readonly length: number;
  get(index: number): RankRowMap;
}

interface Slot {
  id: string;
  rank: unknown;
  index: number;
  map: RankRowMap;
}

function slotsOf(rows: RankRowList): Slot[] {
  const out: Slot[] = [];
  for (let i = 0; i < rows.length; i++) {
    const map = rows.get(i);
    out.push({ id: String(map.get('id') ?? ''), rank: map.get(ROW_RANK_KEY), index: i, map });
  }
  return out;
}

/** The rows' maps in canonical order. */
export function orderedRowMaps<M extends RankRowMap>(rows: { readonly length: number; get(index: number): M }): M[] {
  return canonicalRowOrder(slotsOf(rows)).map((s) => s.map as M);
}

export type RankRequest = { kind: 'move'; id: string; target: RowMoveTarget } | { kind: 'insert'; at?: number; count: number };

function insertGap(sorted: readonly Slot[], at: number | undefined): [number, number] {
  const i = at === undefined ? sorted.length : Math.max(0, Math.min(Math.trunc(at), sorted.length));
  return [i - 1, i];
}

function requestGap(sorted: readonly Slot[], req: RankRequest): { list: Slot[]; gap: [number, number]; count: number } | null {
  if (req.kind === 'insert') return { list: [...sorted], gap: insertGap(sorted, req.at), count: req.count };
  const list = sorted.filter((s) => s.id !== req.id);
  if (list.length === sorted.length) return null;
  const gap = targetGap(list, req.target);
  return gap ? { list, gap, count: 1 } : null;
}

function rankAt(list: readonly Slot[], i: number): string | null {
  return i >= 0 && i < list.length ? (list[i].rank as string) : null;
}

/**
 * The `$rank` writes to make BEFORE the user's own transaction, so they stay
 * out of the user's undo step: unranked rows get keys after the highest one
 * (existing keys are never rewritten), a tie between a gap's two neighbours
 * (only possible in a hand-made or corrupted doc) is spread out, and a gap too
 * narrow for one more key re-ranks the whole table. Empty when nothing needs it.
 */
export function planRankPreparation(rows: RankRowList, requests: readonly RankRequest[]): [RankRowMap, string][] {
  const slots = slotsOf(rows);
  const original = new Map(slots.map((s) => [s, s.rank]));
  const rerankAll = () => {
    const keys = generateNKeysBetween(null, null, slots.length);
    canonicalRowOrder(slots).forEach((s, i) => (s.rank = keys[i]));
  };

  const unranked = slots.filter((s) => !isValidRank(s.rank));
  if (unranked.length > 0) {
    let max: string | null = null;
    for (const s of slots) if (isValidRank(s.rank) && (max === null || s.rank > max)) max = s.rank;
    try {
      const keys = generateNKeysBetween(max, null, unranked.length);
      unranked.forEach((s, i) => (s.rank = keys[i]));
    } catch {
      rerankAll();
    }
  }

  for (const req of requests) {
    const found = requestGap(canonicalRowOrder(slots), req);
    if (!found || found.count === 0) continue;
    const { list, gap, count } = found;
    const [lo, hi] = gap;
    const tied = rankAt(list, lo);
    if (tied !== null && tied === rankAt(list, hi)) {
      let first = lo;
      let last = hi;
      while (first > 0 && list[first - 1].rank === tied) first--;
      while (last + 1 < list.length && list[last + 1].rank === tied) last++;
      try {
        const keys = generateNKeysBetween(rankAt(list, first - 1), rankAt(list, last + 1), last - first + 1);
        for (let i = first; i <= last; i++) list[i].rank = keys[i - first];
      } catch {
        rerankAll();
        continue;
      }
    }
    try {
      generateNKeysBetween(rankAt(list, lo), rankAt(list, hi), count, { suffix: LONGEST_SUFFIX });
    } catch {
      // Fallback: whole-table re-rank, only after ~1,500 bisections of one gap.
      rerankAll();
    }
  }

  return slots.filter((s) => s.rank !== original.get(s)).map((s) => [s.map, s.rank as string]);
}

export function applyRankWrites(writes: readonly [RankRowMap, string][]): void {
  for (const [map, rank] of writes) map.set(ROW_RANK_KEY, rank);
}

/** Gives unranked rows keys after the highest one, never touching a valid key. Returns how many it wrote. */
export function ensureRanks(rows: RankRowList): number {
  const writes = planRankPreparation(rows, []);
  applyRankWrites(writes);
  return writes.length;
}

/** Keys for `count` new rows at sorted position `at` (end when undefined); null when the gap cannot take them. */
export function allocateInsertRanks(rows: RankRowList, at: number | undefined, count: number, suffix: string): string[] | null {
  if (count === 0) return [];
  const sorted = canonicalRowOrder(slotsOf(rows));
  const [lo, hi] = insertGap(sorted, at);
  try {
    return generateNKeysBetween(rankAt(sorted, lo), rankAt(sorted, hi), count, { suffix });
  } catch {
    return null;
  }
}

/** Rewrites the moved row's `$rank` only. False (no write) when the row or anchor is gone or the gap is unusable. */
export function moveRowRank(rows: RankRowList, id: string, target: RowMoveTarget, suffix: string): boolean {
  const sorted = canonicalRowOrder(slotsOf(rows));
  const moved = sorted.find((s) => s.id === id);
  const found = requestGap(sorted, { kind: 'move', id, target });
  if (!moved || !found) return false;
  const { list, gap } = found;
  try {
    const [key] = generateNKeysBetween(rankAt(list, gap[0]), rankAt(list, gap[1]), 1, { suffix });
    moved.map.set(ROW_RANK_KEY, key);
    return true;
  } catch {
    return false;
  }
}
