import { describe, expect, it } from 'vitest';
import {
  ROW_RANK_KEY,
  RANK_MAX_VALID_LENGTH,
  SMALLEST_INTEGER,
  allocateInsertRanks,
  canonicalRowOrder,
  encodeOpSuffix,
  ensureRanks,
  generateKeyBetween,
  generateNKeysBetween,
  isValidRank,
  mix32,
  moveRowInOrder,
  moveRowRank,
  nextRankSeq,
  orderedRowMaps,
  planRankPreparation,
  type RankRowList,
  type RankRowMap,
} from './rank.js';

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function expectOrdered(a: string | null, keys: readonly string[], b: string | null): void {
  let prev = a;
  for (const k of keys) {
    expect(isValidRank(k), k).toBe(true);
    if (prev !== null) expect(prev < k, `${prev} < ${k}`).toBe(true);
    prev = k;
  }
  if (b !== null && prev !== null) expect(prev < b, `${prev} < ${b}`).toBe(true);
}

/** Plain stand-in for Y.Array<Y.Map>: the helpers only need get/set/length. */
function fakeRows(rows: { id: string; rank?: unknown }[]): RankRowList & { maps: Map<string, unknown>[] } {
  const maps = rows.map((r) => {
    const m = new Map<string, unknown>([['id', r.id]]);
    if (r.rank !== undefined) m.set(ROW_RANK_KEY, r.rank);
    return m;
  });
  return { maps, length: maps.length, get: (i: number) => maps[i] as unknown as RankRowMap };
}

const order = (rows: ReturnType<typeof fakeRows>) => orderedRowMaps(rows).map((m) => m.get('id'));

describe('005-AC8 isValidRank', () => {
  it('accepts well-formed keys and rejects the rest', () => {
    for (const ok of ['a0', 'a0V', 'Zz', 'b00', 'a0001', `${SMALLEST_INTEGER}V`]) expect(isValidRank(ok), ok).toBe(true);
    for (const bad of [undefined, null, 3, '', 'a', 'b0', 'a00', 'a0V0', 'a0-', '0a', SMALLEST_INTEGER]) expect(isValidRank(bad), String(bad)).toBe(false);
  });

  it('rejects keys longer than the cap', () => {
    expect(isValidRank(`a0${'V'.repeat(RANK_MAX_VALID_LENGTH - 2)}`)).toBe(true);
    expect(isValidRank(`a0${'V'.repeat(RANK_MAX_VALID_LENGTH - 1)}`)).toBe(false);
  });
});

describe('005-AC8 generateKeyBetween / generateNKeysBetween', () => {
  it('is deterministic without a suffix', () => {
    expect(generateNKeysBetween(null, null, 3)).toEqual(['a0', 'a1', 'a2']);
    expect(generateNKeysBetween(null, null, 3)).toEqual(generateNKeysBetween(null, null, 3));
    expect(generateKeyBetween('a0', 'a1')).toBe('a0V');
  });

  it('never emits the smallest integer, with or without a suffix', () => {
    const b = `A${'0'.repeat(25)}1`;
    for (const suffix of [undefined, '1111111', encodeOpSuffix(7, 1)]) {
      const k = generateKeyBetween(null, b, { suffix });
      expect(k.startsWith(SMALLEST_INTEGER) ? k !== SMALLEST_INTEGER : true).toBe(true);
      expectOrdered(null, [k], b);
    }
  });

  it('keeps prefix traps strictly inside their bounds', () => {
    const traps: [string | null, string | null, number][] = [
      [null, 'a001', 2],
      ['Zz', 'a0011', 2],
      [null, 'a01', 5],
      ['a0LZ5', 'a0MY1', 1],
      ['a0', 'a00001', 1],
    ];
    for (const [a, b, n] of traps) {
      for (const suffix of [undefined, '1111111', 'zzzzzzz', encodeOpSuffix(0xdeadbeef, 42)]) {
        expectOrdered(a, generateNKeysBetween(a, b, n, { suffix }), b);
      }
    }
  });

  it('holds a < k0 < ... < b on 10,000 random allocations', () => {
    const rand = rng(72);
    const pool = new Set([...generateNKeysBetween(null, null, 8), 'a001', 'a0011', 'a01', 'a0LZ5', 'a0MY1', 'a00001', 'Zz']);
    for (let i = 0; i < 10_000; i++) {
      const sorted = [...pool].sort();
      const x = Math.floor(rand() * (sorted.length + 1)) - 1;
      const y = x + 1 + Math.floor(rand() * 3);
      const a = x < 0 ? null : sorted[x];
      const b = y >= sorted.length ? null : sorted[y];
      const count = 1 + Math.floor(rand() * 4);
      const pick = rand();
      const suffix = pick < 0.25 ? undefined : pick < 0.4 ? '1111111' : pick < 0.55 ? 'zzzzzzz' : encodeOpSuffix(Math.floor(rand() * 2 ** 32), i + 1);
      const keys = generateNKeysBetween(a, b, count, { suffix });
      expect(keys).toHaveLength(count);
      expectOrdered(a, keys, b);
      if (pool.size < 400) for (const k of keys) pool.add(k);
    }
  });

  it('stays short over 1,000 prepends and 1,000 appends', () => {
    let first = 'a0';
    let last = 'a0';
    for (let seq = 1; seq <= 1000; seq++) {
      const suffix = encodeOpSuffix(1234, seq);
      const head = generateKeyBetween(null, first, { suffix });
      const tail = generateKeyBetween(last, null, { suffix });
      expectOrdered(null, [head, first], null);
      expectOrdered(last, [tail], null);
      first = head;
      last = tail;
    }
    expect(first.length).toBeLessThanOrEqual(14);
    expect(last.length).toBeLessThanOrEqual(14);
  });

  it('stays bounded over 200 same-gap bisections in both directions', () => {
    for (const hugLow of [true, false]) {
      let lo = 'a0';
      let hi = 'a1';
      for (let seq = 1; seq <= 200; seq++) {
        const k = generateKeyBetween(lo, hi, { suffix: encodeOpSuffix(99, seq) });
        expectOrdered(lo, [k], hi);
        if (hugLow) hi = k;
        else lo = k;
      }
      expect(Math.max(lo.length, hi.length)).toBeLessThanOrEqual(55);
    }
  });

  it('gives concurrent drops into one gap distinct keys inside it', () => {
    const [p, q] = generateNKeysBetween(null, null, 2);
    const x = generateKeyBetween(p, q, { suffix: encodeOpSuffix(1, 1) });
    const y = generateKeyBetween(p, q, { suffix: encodeOpSuffix(2, 1) });
    expect(x).not.toBe(y);
    expectOrdered(p, [x < y ? x : y, x < y ? y : x], q);
  });

  it('throws instead of exceeding the length cap', () => {
    const long = `a0${'V'.repeat(250)}`;
    expect(() => generateKeyBetween(long, `${long}1`, { suffix: '1111111' })).toThrow();
  });
});

describe('005-AC8 encodeOpSuffix', () => {
  it('mixes client ids bijectively', () => {
    const seen = new Set<number>();
    for (let i = 0; i < 65536; i++) seen.add(mix32(i));
    for (const x of [0xffffffff, 0x80000000, 123456789]) seen.add(mix32(x));
    expect(seen.size).toBe(65536 + 3);
  });

  it('is a fixed six-character client part plus the shortest sequence', () => {
    expect(encodeOpSuffix(5, 60)).toHaveLength(7);
    expect(encodeOpSuffix(5, 61)).toHaveLength(8);
    expect(encodeOpSuffix(5, 3720)).toHaveLength(8);
    expect(encodeOpSuffix(5, 3721)).toHaveLength(9);
    expect(encodeOpSuffix(5, 1).slice(0, 6)).toBe(encodeOpSuffix(5, 999).slice(0, 6));
    expect(encodeOpSuffix(0xffffffff, Number.MAX_SAFE_INTEGER)).not.toContain('0');
    expect(() => encodeOpSuffix(-1, 1)).toThrow();
    expect(() => encodeOpSuffix(1, 1.5)).toThrow();
  });

  it('never repeats a sequence for one document', () => {
    const doc = {};
    expect([nextRankSeq(doc), nextRankSeq(doc), nextRankSeq({})]).toEqual([1, 2, 1]);
  });
});

describe('canonicalRowOrder', () => {
  it('sorts ranked rows by key then id then index, unranked rows last by index', () => {
    const sorted = canonicalRowOrder([
      { id: 'u2', rank: undefined, index: 0 },
      { id: 'b', rank: 'a1', index: 1 },
      { id: 'a', rank: 'a1', index: 2 },
      { id: 'c', rank: 'a0', index: 3 },
      { id: 'u1', rank: 'b0', index: 4 },
    ]);
    expect(sorted.map((e) => e.id)).toEqual(['c', 'a', 'b', 'u2', 'u1']);
  });
});

describe('moveRowInOrder', () => {
  const rows = ['a', 'b', 'c', 'd'].map((id) => ({ id }));
  const ids = (r: readonly { id: string }[]) => r.map((x) => x.id);
  it('removes the row before resolving its anchor', () => {
    expect(ids(moveRowInOrder(rows, 'a', { before: 'c' }))).toEqual(['b', 'a', 'c', 'd']);
    expect(ids(moveRowInOrder(rows, 'a', { after: 'c' }))).toEqual(['b', 'c', 'a', 'd']);
    expect(ids(moveRowInOrder(rows, 'd', 'start'))).toEqual(['d', 'a', 'b', 'c']);
    expect(ids(moveRowInOrder(rows, 'a', 'end'))).toEqual(['b', 'c', 'd', 'a']);
  });
  it('is a no-op for a missing row or anchor', () => {
    expect(moveRowInOrder(rows, 'x', 'end')).toBe(rows);
    expect(moveRowInOrder(rows, 'a', { before: 'x' })).toBe(rows);
    expect(moveRowInOrder(rows, 'a', { before: 'a' })).toBe(rows);
  });
});

describe('Y.Doc row helpers', () => {
  it('ensureRanks ranks only unranked rows, after the highest key', () => {
    const rows = fakeRows([{ id: 'a', rank: 'a5' }, { id: 'b' }, { id: 'c', rank: 'a2' }, { id: 'd', rank: 'x' }]);
    expect(ensureRanks(rows)).toBe(2);
    expect(rows.maps[0].get(ROW_RANK_KEY)).toBe('a5');
    expect(rows.maps[2].get(ROW_RANK_KEY)).toBe('a2');
    expect(order(rows)).toEqual(['c', 'a', 'b', 'd']);
    expect(ensureRanks(rows)).toBe(0);
  });

  it('moves a row by its own key only, against global neighbours', () => {
    const keys = generateNKeysBetween(null, null, 4);
    const rows = fakeRows(['p', 'h', 'q', 'x'].map((id, i) => ({ id, rank: keys[i] })));
    expect(moveRowRank(rows, 'x', { before: 'q' }, encodeOpSuffix(1, 1))).toBe(true);
    expect(order(rows)).toEqual(['p', 'h', 'x', 'q']);
    expect(rows.maps.slice(0, 3).map((m) => m.get(ROW_RANK_KEY))).toEqual(keys.slice(0, 3));
    expect(moveRowRank(rows, 'x', { before: 'gone' }, encodeOpSuffix(1, 2))).toBe(false);
  });

  it('spreads a pre-existing tie before allocating into it', () => {
    const rows = fakeRows([
      { id: 'p', rank: 'a0' },
      { id: 'x', rank: 'a5' },
      { id: 'y', rank: 'a5' },
      { id: 'q', rank: 'a9' },
      { id: 'z', rank: 'b00' },
    ]);
    const writes = planRankPreparation(rows, [{ kind: 'move', id: 'z', target: { after: 'x' } }]);
    expect(writes.map(([m]) => m.get('id')).sort()).toEqual(['x', 'y']);
    for (const [m, r] of writes) m.set(ROW_RANK_KEY, r);
    expect(moveRowRank(rows, 'z', { after: 'x' }, encodeOpSuffix(3, 1))).toBe(true);
    expect(order(rows)).toEqual(['p', 'x', 'z', 'y', 'q']);
  });

  it('allocates insert keys at a clamped position', () => {
    const rows = fakeRows([{ id: 'a', rank: 'a0' }, { id: 'b', rank: 'a1' }]);
    const keys = allocateInsertRanks(rows, 99, 2, encodeOpSuffix(4, 1))!;
    expectOrdered('a1', keys, null);
    const front = allocateInsertRanks(rows, -5, 1, encodeOpSuffix(4, 2))!;
    expectOrdered(null, front, 'a0');
  });

  it('re-ranks the table when a gap cannot take another key', () => {
    const long = `a0${'V'.repeat(250)}`;
    const rows = fakeRows([{ id: 'a', rank: long }, { id: 'b', rank: `${long}1` }, { id: 'c', rank: 'a2' }]);
    const writes = planRankPreparation(rows, [{ kind: 'move', id: 'c', target: { after: 'a' } }]);
    for (const [m, r] of writes) m.set(ROW_RANK_KEY, r);
    expect(order(rows)).toEqual(['a', 'b', 'c']);
    expect(moveRowRank(rows, 'c', { after: 'a' }, encodeOpSuffix(5, 1))).toBe(true);
    expect(order(rows)).toEqual(['a', 'c', 'b']);
  });
});
