import { describe, expect, it } from 'vitest';
import type { TableColumn, TableRow } from '../contracts.js';
import type { TableFilterRule } from './query.js';
import { applyFilters, applySearch, applySort } from './query.js';

const cols: TableColumn[] = [
  { id: 'week', name: 'Week', type: 'select', options: [{ value: 'W8', color: 'blue' }, { value: 'W9', color: 'green' }] },
  { id: 'owner', name: 'Owner', type: 'user' },
  { id: 'status', name: 'Status', type: 'status', options: [
    { value: 'PLANNING', color: 'purple' },
    { value: 'IN PROG', color: 'blue' },
    { value: 'DONE', color: 'green' },
  ] },
  { id: 'points', name: 'Points', type: 'number' },
  { id: 'due', name: 'Due', type: 'date' },
  { id: 'name', name: 'Name', type: 'text' },
];

function row(id: string, values: Partial<Record<string, unknown>>): TableRow {
  const full: Record<string, unknown> = { week: null, owner: null, status: null, points: null, due: null, name: null, ...values };
  return { id, values: full as TableRow['values'] };
}

describe('query: applySort — select/status by option order, not alphabetical', () => {
  it('status sorts by option-list order (PLANNING, IN PROG, DONE), not alphabetically', () => {
    const rows = [row('a', { status: 'DONE' }), row('b', { status: 'PLANNING' }), row('c', { status: 'IN PROG' })];
    const sorted = applySort(rows, cols, [{ column: 'status', dir: 'asc' }]);
    expect(sorted.map((r) => r.id)).toEqual(['b', 'c', 'a']); // PLANNING, IN PROG, DONE
  });

  it('desc reverses the option order too', () => {
    const rows = [row('a', { status: 'DONE' }), row('b', { status: 'PLANNING' }), row('c', { status: 'IN PROG' })];
    const sorted = applySort(rows, cols, [{ column: 'status', dir: 'desc' }]);
    expect(sorted.map((r) => r.id)).toEqual(['a', 'c', 'b']); // DONE, IN PROG, PLANNING
  });
});

describe('query: applySort — empty values always sort last', () => {
  it('in ascending order', () => {
    const rows = [row('a', { points: null }), row('b', { points: 5 }), row('c', { points: 1 })];
    const sorted = applySort(rows, cols, [{ column: 'points', dir: 'asc' }]);
    expect(sorted.map((r) => r.id)).toEqual(['c', 'b', 'a']);
  });

  it('in descending order — empty is STILL last, not first', () => {
    const rows = [row('a', { points: null }), row('b', { points: 5 }), row('c', { points: 1 })];
    const sorted = applySort(rows, cols, [{ column: 'points', dir: 'desc' }]);
    expect(sorted.map((r) => r.id)).toEqual(['b', 'c', 'a']);
  });
});

describe('query: applySort — several keys', () => {
  it('uses the first key of a column and compares each column once', () => {
    let reads = 0;
    const rows = Array.from({ length: 50 }, (_, i) => {
      const r = row(`r${i}`, { points: i % 2, name: 'same' });
      Object.defineProperty(r.values, 'name', { get: () => (reads++, 'same') });
      return r;
    });
    const sort = [{ column: 'points', dir: 'desc' as const }, ...Array.from({ length: 1000 }, () => ({ column: 'name', dir: 'asc' as const })), { column: 'points', dir: 'asc' as const }];
    const sorted = applySort(rows, cols, sort);
    expect(sorted.map((r) => r.id)).toEqual([...rows.filter((_, i) => i % 2), ...rows.filter((_, i) => i % 2 === 0)].map((r) => r.id));
    expect(reads).toBeLessThan(50 * 2 * 10);
  });
});

describe('query: applySort — dates compare as ISO strings', () => {
  it('orders chronologically via plain string comparison', () => {
    const rows = [row('a', { due: '2026-09-01' }), row('b', { due: '2026-08-26' }), row('c', { due: '2026-08-26T14:30' })];
    const sorted = applySort(rows, cols, [{ column: 'due', dir: 'asc' }]);
    expect(sorted.map((r) => r.id)).toEqual(['b', 'c', 'a']);
  });
});

describe('query: applyFilters', () => {
  const rows = [
    row('a', { status: 'DONE', name: 'Alpha', points: 10 }),
    row('b', { status: 'IN PROG', name: 'Beta', points: 3 }),
    row('c', { status: null, name: null, points: null }),
  ];

  it('is_empty / is_not_empty', () => {
    expect(applyFilters(rows, cols, { op: 'and', rules: [{ column: 'status', operator: 'is_empty' }] }).map((r) => r.id)).toEqual(['c']);
    expect(applyFilters(rows, cols, { op: 'and', rules: [{ column: 'status', operator: 'is_not_empty' }] }).map((r) => r.id)).toEqual(['a', 'b']);
  });

  it('is_any_of / is_none_of', () => {
    const anyOf = applyFilters(rows, cols, { op: 'and', rules: [{ column: 'status', operator: 'is_any_of', value: ['DONE'] }] });
    expect(anyOf.map((r) => r.id)).toEqual(['a']);
    const noneOf = applyFilters(rows, cols, { op: 'and', rules: [{ column: 'status', operator: 'is_none_of', value: ['DONE'] }] });
    expect(noneOf.map((r) => r.id)).toEqual(['b', 'c']);
  });

  it('gt/lt/gte/lte on number', () => {
    expect(applyFilters(rows, cols, { op: 'and', rules: [{ column: 'points', operator: 'gt', value: 5 }] }).map((r) => r.id)).toEqual(['a']);
    expect(applyFilters(rows, cols, { op: 'and', rules: [{ column: 'points', operator: 'lte', value: 3 }] }).map((r) => r.id)).toEqual(['b']);
  });

  it('contains is case- and diacritic-insensitive', () => {
    const withCyrillic = [row('x', { name: 'Пошук цілі' }), row('y', { name: 'Something else' })];
    const found = applyFilters(withCyrillic, cols, { op: 'and', rules: [{ column: 'name', operator: 'contains', value: 'ПОШУК' }] });
    expect(found.map((r) => r.id)).toEqual(['x']);
  });

  it('op: or combines rules with OR instead of AND', () => {
    const matched = applyFilters(rows, cols, {
      op: 'or',
      rules: [
        { column: 'status', operator: 'is', value: 'DONE' },
        { column: 'points', operator: 'lt', value: 5 },
      ],
    });
    expect(matched.map((r) => r.id).sort()).toEqual(['a', 'b']);
  });

  it('a rule referencing an unknown column matches nothing rather than throwing', () => {
    const matched = applyFilters(rows, cols, { op: 'and', rules: [{ column: 'ghost', operator: 'is_empty' }] });
    expect(matched).toEqual([]);
  });

  it('a filter over the limits matches no row, one at the limits works', () => {
    const cols: TableColumn[] = [{ id: 'name', name: 'Name', type: 'text' }];
    const rows: TableRow[] = [{ id: 'r1', values: { name: 'Item' } }];
    const run = (rules: Array<{ column: string; operator: 'is_not_empty' | 'is_any_of' | 'is_not'; value?: unknown }>) => applyFilters(rows, cols, { op: 'and', rules });
    const rule = { column: 'name', operator: 'is_not_empty' } as const;
    const values = (n: number) => Array.from({ length: n }, (_, i) => (i ? `v${i}` : 'Item'));
    expect(run(Array(100).fill(rule))).toHaveLength(1);
    expect(run(Array(101).fill(rule))).toHaveLength(0);
    expect(run([{ column: 'name', operator: 'is_any_of', value: values(1000) }])).toHaveLength(1);
    expect(run([{ column: 'name', operator: 'is_any_of', value: values(1001) }])).toHaveLength(0);
    expect(run([{ column: 'name', operator: 'is_not', value: 'x'.repeat(100_000) }])).toHaveLength(1);
    expect(run([{ column: 'name', operator: 'is_not', value: 'x'.repeat(100_001) }])).toHaveLength(0);
    // A list in a list would hide its size; a date is what an unquoted one in a file becomes.
    for (const value of [[['x']], { a: 'x' }, [{ a: 'x' }]]) expect(run([{ column: 'name', operator: 'is_not', value }])).toHaveLength(0);
    for (const value of [new Date(0), [new Date(0)], null, [null, 1, true]]) expect(run([{ column: 'name', operator: 'is_not', value }])).toHaveLength(1);
  });

  it('reads the value of a rule once, not again for every row', () => {
    const cols: TableColumn[] = [
      { id: 'text', name: 'Text', type: 'text' },
      { id: 'number', name: 'Number', type: 'number' },
      { id: 'list', name: 'List', type: 'select', multiple: true, options: [] },
      { id: 'date', name: 'Date', type: 'date' },
    ];
    const rows: TableRow[] = Array.from({ length: 50 }, (_, i) => ({ id: `r${i}`, values: { text: `b${i}`, number: i, list: ['b', 'c'], date: '2026-01-14' } }));
    const cases: Array<[string, TableFilterRule['operator'], unknown, number]> = [
      ['text', 'is', 'B7', 1],
      ['text', 'contains', 'B1', 11],
      ['text', 'starts_with', 'b2', 11],
      ['text', 'gt', 'b8', 1],
      ['text', 'between', ['b10', 'b19'], 10],
      ['number', 'gte', '40', 10],
      ['number', 'between', [null, '4'], 5],
      ['list', 'is', ['c', 'b'], 50],
      ['list', 'has_all', ['b', 'x'], 0],
      ['list', 'has_any', ['b', 'x'], 50],
      ['list', 'is_none_of', ['b'], 0],
      ['text', 'is_any_of', ['b1', 'b2'], 2],
      ['date', 'last_n_days', '7', 50],
    ];
    for (const [column, operator, value, matches] of cases) {
      let reads = 0;
      const rule = { column, operator, get value() { reads++; return value; } };
      expect(applyFilters(rows, cols, { op: 'and', rules: [rule] }, { now: new Date('2026-01-15T12:00:00Z') }), `${column} ${operator}`).toHaveLength(matches);
      expect(reads, `${column} ${operator}`).toBeLessThanOrEqual(2);
    }
  });

  it('last_n_days clamps out-of-range and non-numeric values instead of throwing RangeError', () => {
    const dueCols: TableColumn[] = [{ id: 'due', name: 'Due', type: 'date' }];
    const now = new Date('2026-06-15T12:00:00Z');
    const dueRows = [row('recent', { due: '2026-06-12' }), row('old', { due: '2026-05-01' })];
    const run = (value: unknown) =>
      applyFilters(dueRows, dueCols, { op: 'and', rules: [{ column: 'due', operator: 'last_n_days', value }] }, { now });

    expect(run(7).map((r) => r.id)).toEqual(['recent']);
    for (const bad of [1e12, -1e12, Infinity, -Infinity, Number.NaN, 'soon', null, undefined, 0]) {
      expect(() => run(bad)).not.toThrow();
    }
  });
});

describe('query: applySearch — case- and diacritic-insensitive, Cyrillic aware', () => {
  // Cyrillic 'й' can arrive as one precomposed codepoint (U+0439) or as the
  // base letter 'и' (U+0438) + a combining breve (U+0306) — visually
  // identical, different bytes. Built via \u escapes so the two forms used
  // below are unambiguous.
  const YO_PRECOMPOSED = '\u0439';
  const YO_DECOMPOSED = '\u0438\u0306';

  const rows = [
    row('a', { name: 'Передати проєкт' }),
    row('b', { name: `${YO_PRECOMPOSED}огурт` }), // "йогурт", precomposed й
    row('c', { name: 'unrelated' }),
  ];

  it('matches regardless of case', () => {
    expect(applySearch(rows, cols, 'ПЕРЕДАТИ').map((r) => r.id)).toEqual(['a']);
  });

  it('matches a precomposed letter against its decomposed (base + combining mark) form', () => {
    const decomposedQuery = `${YO_DECOMPOSED}огурт`;
    expect(rows[1].values.name).not.toBe(decomposedQuery); // sanity: genuinely different strings
    expect(applySearch(rows, cols, decomposedQuery).map((r) => r.id)).toEqual(['b']);
  });

  it('empty query returns all rows', () => {
    expect(applySearch(rows, cols, '  ')).toEqual(rows);
  });

  it('searches numbers as text too', () => {
    const numRows = [row('x', { points: 42 }), row('y', { points: 7 })];
    expect(applySearch(numRows, cols, '42').map((r) => r.id)).toEqual(['x']);
  });
});
