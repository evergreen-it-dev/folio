import type { Root, Table } from 'mdast';
import { expect, it } from 'vitest';
import { MAX_PADDED_CELLS, remarkTablePadding } from './tablePadding.js';

const cell = () => ({ type: 'tableCell' as const, children: [] });
const table = (align: number, ...rows: number[]): Table => ({
  type: 'table',
  align: Array<null>(align).fill(null),
  children: rows.map((n) => ({ type: 'tableRow' as const, children: Array.from({ length: n }, cell) })),
});
const run = (tables: Table[], shared?: { left: number }) => {
  remarkTablePadding(shared)({ type: 'root', children: tables } as Root);
  return tables.map((t) => t.align !== null);
};

it('fills rows up while the document has cells left, and no longer after that', () => {
  const half = () => table(101, 101, ...Array<number>(MAX_PADDED_CELLS / 200).fill(1)); // 10,000 missing
  expect(run([half(), half(), half(), table(2, 2, 2), table(2, 2, 1)])).toEqual([true, true, false, true, false]);
});

it('counts a body row that is wider than the header, which the DOCX export follows', () => {
  expect(run([table(1, 1, 5_000, 1, 1, 1, 1)])).toEqual([false]);
});

it('one document in several pieces shares one budget, another document starts again', () => {
  const plugin = remarkTablePadding();
  const large = () => table(200, 200, ...Array<number>(100).fill(1)); // 19,900 missing
  for (let i = 0; i < 2; i++) {
    const tree = { type: 'root', children: [large()] } as Root;
    plugin(tree);
    expect((tree.children[0] as Table).align).not.toBeNull();
  }
  const shared = { left: MAX_PADDED_CELLS };
  expect([run([large()], shared), run([large()], shared)]).toEqual([[true], [false]]);
});

it('leaves alone what remarkOfm puts in the place of a row', () => {
  const formula = table(2, 2, 2);
  formula.children.push({ type: 'inlineCode', value: 'E' } as unknown as Table['children'][number]);
  expect(run([formula])).toEqual([true]);
});
