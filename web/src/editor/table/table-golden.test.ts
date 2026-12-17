/**
 * Golden bytes for the table editor (editor-cleanup plan, stage 4, step 1).
 *
 * Characterisation tests: every expected output below was generated ONCE from
 * the code as it stands and stored in `__fixtures__/table-golden/golden.json`.
 * Later steps rewrite `table-widget.ts` (row-wise writes, a `TableHost`
 * interface, a Lezer cell tokenizer ...). The bytes a table has after an
 * operation must stay identical through that work, or the difference must be
 * named and the fixture regenerated on purpose:
 *
 *     UPDATE_TABLE_GOLDEN=1 npx vitest run web/src/editor/table-golden.test.ts
 *
 * The runner `runOp` follows `applyEdit` in table-widget.ts line by line, but
 * on a bare `EditorState`: `tableRangeAt` finds the block (callout prefix
 * included), `unquoteLines` + `parseGfmTable` read it, the mutation and
 * `serializeGfmTable` produce the new rows, `quoteLines` writes them back. All
 * of those are the production functions; only the DOM around them is left out.
 * `table-collab.dom.test.ts` ties this runner to the real widget.
 *
 * Reading a fixture entry: `null` means "applyEdit would write nothing" (the
 * mutation left the serialized table equal to the source); anything else is the
 * whole document after the edit.
 */
import { EditorState } from '@codemirror/state';
import { ensureSyntaxTree } from '@codemirror/language';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  HEADER_ROW,
  cycleAlign,
  deleteColumn,
  deleteRow,
  insertColumn,
  insertRow,
  mergeRange,
  moveColumn,
  moveRow,
  parseGfmTable,
  rangeClipboardText,
  serializeGfmTable,
  setAlign,
  setCell,
  setColumnWidths,
  setRangeBackground,
  setTableDisplay,
  spanMatrix,
  isRowSpan,
  expandRange,
  unmergeRange,
  type GfmTable,
} from './model/gfm-table';
import { quoteLines, tableRangeAt, unquoteLines } from '../live-decorations';
import { markdownEditorExtensions } from '../markdown-setup';
import { pastedTable, tablePasteEdit } from './cm/table-widget';

type Mutation = (table: GfmTable) => GfmTable;

/* ----------------------------------------------------------------- runner -- */

function stateOf(doc: string): EditorState {
  const state = EditorState.create({ doc, extensions: [markdownEditorExtensions()] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state;
}

/** Where the widget sits: the first line that is a table row or a metadata line. */
function tablePos(state: EditorState): number {
  for (let n = 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n);
    const m = /^(?:\s*>\s?)*(?=\||\[\/\/\]: #)/.exec(line.text);
    if (m) return line.from + m[0].length;
  }
  // A table written without outer pipes: the corpus keeps those at line 1.
  return 0;
}

/** `applyEdit` without the DOM. Returns the document after the write, or null when nothing is written. */
function runOp(doc: string, mutate: Mutation): string | null {
  const state = stateOf(doc);
  const range = tableRangeAt(state.doc, (ensureSyntaxTree(state, state.doc.length, 5000))!, tablePos(state));
  if (!range) throw new Error('tableRangeAt found no table');
  const written = state.doc.sliceString(range.from, range.to);
  const source = range.prefix ? unquoteLines(written) : written;
  const table = parseGfmTable(source);
  if (!table) throw new Error('parseGfmTable failed');
  const next = serializeGfmTable(mutate(table));
  if (next === source) return null;
  const insert = quoteLines(next, range.prefix);
  return state.doc.sliceString(0, range.from) + insert + state.doc.sliceString(range.to);
}

/* ----------------------------------------------------------------- corpus -- */

const META = '[//]: # (folio-table: bg=A1:yellow,B2:red; w=1:30%; display=full)';

/** Name -> whole document. Every document holds exactly one table. */
const CORPUS: Record<string, string> = {
  simple: '| Name | Qty |\n| --- | --- |\n| Bolt | 12 |\n| Nut | 3 |\n',
  'align-left': '| a | b |\n| :--- | :--- |\n| 1 | 2 |\n',
  'align-center': '| a | b |\n| :---: | :---: |\n| 1 | 2 |\n',
  'align-right': '| a | b |\n| ---: | ---: |\n| 1 | 2 |\n',
  'align-mixed': '| l | c | r | n |\n| :--- | :---: | ---: | --- |\n| 1 | 2 | 3 | 4 |\n| 5 | 6 | 7 | 8 |\n',
  'unpadded': '|a|b|\n|-|-|\n|1|2|\n',
  'no-outer-pipes': 'a | b\n--- | ---\n1 | 2\n',
  'escaped-pipe': '| expr | meaning |\n| --- | --- |\n| a \\| b | or |\n| c | d \\| e \\| f |\n',
  'code-with-pipe': '| code | note |\n| --- | --- |\n| `a \\| b` | pipe in code |\n| `x` | plain |\n',
  cjk: '| 名前 | 数 |\n| --- | --- |\n| ボルト | 12 |\n| ナット | 3 |\n',
  emoji: '| e | v |\n| --- | --- |\n| \u{1F389} party | 1 |\n| \u{1F468}‍\u{1F469}‍\u{1F467} family | 2 |\n| \u{1F1FA}\u{1F1E6} flag | 3 |\n',
  surrogate: '| \u{1D54F} | \u{20BB7} |\n| --- | --- |\n| \u{1D54F}\u{1D54F} | \u{20BB7}\u{20BB7} |\n',
  'empty-cells': '| a | b | c |\n| --- | --- | --- |\n|  | 2 |  |\n|  |  |  |\n',
  'empty-header': '|  |  |\n| --- | --- |\n| 1 | 2 |\n',
  'ragged-short': '| a | b | c |\n| --- | --- | --- |\n| 1 |\n| 1 | 2 |\n| 1 | 2 | 3 |\n',
  'ragged-long': '| a | b |\n| --- | --- |\n| 1 | 2 | 3 | 4 |\n| 5 |\n',
  'header-only': '| a | b |\n| --- | --- |\n',
  'single-column': '| only |\n| --- |\n| 1 |\n| 2 |\n',
  'single-cell': '| x |\n| --- |\n| y |\n',
  'meta-line': `${META}\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n`,
  'meta-layout': '[//]: # (folio-table: layout=columns; bg=-1:blue)\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n',
  'meta-inline-legacy': '| A | B |\n| --- | --- |\n[//]: # (folio-table: bg=A1:green)\n| 1 | 2 |\n',
  'merged-cols': '| Wide |||\n| --- | --- | --- |\n| a | b | c |\n',
  'merged-rows': '| a | b |\n| --- | --- |\n| tall | x |\n| ^^ | y |\n| z | w |\n',
  'inline-markup': '| style | demo |\n| --- | --- |\n| bold | **strong** and *em* and ~~gone~~ |\n| ==mark== | ==hot=={.red} |\n',
  'links-images': '| what | markup |\n| --- | --- |\n| link | [site](https://example.com/a?b=1) |\n| image | ![alt text](assets/pic.png) |\n| wiki | [[Some Page]] and [[Other|alias]] |\n| mention | @[Ada Lovelace](user:ada) |\n',
  'cell-lists': '| list | text |\n| --- | --- |\n| • one<br>• two | plain |\n| 1. a<br>2. b | [ ] todo |\n',
  'cell-breaks': '| a | b |\n| --- | --- |\n| line1<br>line2 | x |\n',
  'html-entities': '| a | b |\n| --- | --- |\n| &lt;tag&gt; | &amp; |\n| <b>bold</b> | 5 > 3 |\n',
  'wide-cells': `| header | notes |\n| --- | --- |\n| ${'long text '.repeat(12).trim()} | short |\n`,
  'many-rows': `| n | sq |\n| --- | --- |\n${Array.from({ length: 12 }, (_, i) => `| ${i} | ${i * i} |`).join('\n')}\n`,
  'many-cols': `| ${Array.from({ length: 8 }, (_, i) => `c${i}`).join(' | ')} |\n| ${Array.from({ length: 8 }, () => '---').join(' | ')} |\n| ${Array.from({ length: 8 }, (_, i) => i).join(' | ')} |\n`,
  'doc-start': '| a | b |\n| --- | --- |\n| 1 | 2 |\n\ntext after\n',
  'doc-end-no-newline': 'text before\n\n| a | b |\n| --- | --- |\n| 1 | 2 |',
  'doc-middle': '# Title\n\nintro\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\noutro\n',
  'callout-note': '> [!NOTE] Heads up\n> | a | b |\n> | --- | --- |\n> | 1 | 2 |\n',
  'callout-blank-between': '> [!TIP]\n> text\n>\n> | a | b |\n> | :--- | ---: |\n> | 1 | 2 |\n>\n> more\n',
  'callout-meta': `> [!NOTE]\n> ${META}\n>\n> | a | b |\n> | --- | --- |\n> | 1 | 2 |\n`,
  'quote-plain': '> | a | b |\n> | --- | --- |\n> | 1 | 2 |\n',
  'windows-line-endings': '| a | b |\r\n| --- | --- |\r\n| 1 | 2 |\r\n',
};

/* ------------------------------------------------------------- operations -- */

interface Op {
  name: string;
  /** Run on every corpus entry (default) or only on the ones in `TEXT_TABLES`. */
  wide?: boolean;
  /** Mutation for a table of `rows` body rows and `cols` columns, or null when the op does not apply. */
  build(rows: number, cols: number): Mutation | null;
}

const TEXTS: Record<string, string> = {
  plain: 'edited',
  pipe: 'a | b',
  'code-pipe': '`x | y`',
  cjk: '日本語',
  emoji: '\u{1F389}\u{1F468}‍\u{1F469}',
  surrogate: '\u{1D54F}\u{20BB7}',
  markup: '**b** [l](u) ![i](p.png) [[W]] ==h=={.red}',
  breaks: 'one<br>two',
  empty: '',
  backslash: 'back\\slash \\| done',
};

const OPS: Op[] = [
  { name: 'reformat', build: () => (t) => t },
  ...Object.entries(TEXTS).flatMap(([key, value]): Op[] => [
    { name: `set-first-body:${key}`, wide: !['plain', 'pipe'].includes(key), build: (rows) => (rows > 0 ? (t) => setCell(t, 0, 0, value) : null) },
    { name: `set-header-last:${key}`, wide: !['plain', 'pipe'].includes(key), build: (_r, cols) => (t) => setCell(t, HEADER_ROW, cols - 1, value) },
  ]),
  { name: 'set-last-body-last-col', build: (rows, cols) => (rows > 0 ? (t) => setCell(t, rows - 1, cols - 1, 'tail') : null) },
  { name: 'set-out-of-range', build: (rows, cols) => (t) => setCell(setCell(t, rows + 3, 0, 'x'), 0, cols + 3, 'y') },
  { name: 'clear-first-body', build: (rows) => (rows > 0 ? (t) => setCell(t, 0, 0, '') : null) },
  { name: 'clear-header', build: () => (t) => setCell(t, HEADER_ROW, 0, '') },
  { name: 'insert-row-above-first', build: () => (t) => insertRow(t, -1) },
  { name: 'insert-row-below-first', build: (rows) => (rows > 0 ? (t) => insertRow(t, 0) : null) },
  { name: 'insert-row-at-end', build: (rows) => (t) => insertRow(t, rows - 1) },
  { name: 'tab-in-last-cell-new-row', build: (rows, cols) => (rows > 0 ? (t) => insertRow(setCell(t, rows - 1, cols - 1, 'last'), rows - 1) : null) },
  { name: 'insert-col-left-of-first', build: () => (t) => insertColumn(t, -1) },
  { name: 'insert-col-right-of-first', build: () => (t) => insertColumn(t, 0) },
  { name: 'insert-col-at-end', build: (_r, cols) => (t) => insertColumn(t, cols - 1) },
  { name: 'delete-first-row', build: (rows) => (rows > 0 ? (t) => deleteRow(t, 0) : null) },
  { name: 'delete-last-row', build: (rows) => (rows > 0 ? (t) => deleteRow(t, rows - 1) : null) },
  { name: 'delete-first-col', build: () => (t) => deleteColumn(t, 0) },
  { name: 'delete-last-col', build: (_r, cols) => (t) => deleteColumn(t, cols - 1) },
  { name: 'move-first-row-down', build: (rows) => (rows > 1 ? (t) => moveRow(t, 0, 1) : null) },
  { name: 'move-last-row-to-top', build: (rows) => (rows > 1 ? (t) => moveRow(t, rows - 1, 0) : null) },
  { name: 'move-first-col-right', build: (_r, cols) => (cols > 1 ? (t) => moveColumn(t, 0, 1) : null) },
  { name: 'move-last-col-to-front', build: (_r, cols) => (cols > 1 ? (t) => moveColumn(t, cols - 1, 0) : null) },
  { name: 'align-first-left', build: () => (t) => setAlign(t, 0, 'left') },
  { name: 'align-first-center', build: () => (t) => setAlign(t, 0, 'center') },
  { name: 'align-first-right', build: () => (t) => setAlign(t, 0, 'right') },
  { name: 'align-first-none', build: () => (t) => setAlign(t, 0, null) },
  { name: 'align-last-center', build: (_r, cols) => (t) => setAlign(t, cols - 1, 'center') },
  { name: 'align-cycle-twice', build: () => (t) => cycleAlign(cycleAlign(t, 0), 0) },
  { name: 'display-full', build: () => (t) => setTableDisplay(t, 'full') },
  { name: 'display-narrow', build: () => (t) => setTableDisplay(t, 'narrow') },
  { name: 'column-widths-set', build: () => (t) => setColumnWidths(t, new Map([[0, '40%']])) },
  { name: 'column-widths-clear', build: () => (t) => setColumnWidths(t, null) },
  { name: 'colour-first-cell-red', build: (rows) => (rows > 0 ? (t) => setRangeBackground(t, { top: 0, bottom: 0, left: 0, right: 0 }, 'red') : null) },
  { name: 'colour-header-row-blue', build: (_r, cols) => (t) => setRangeBackground(t, { top: HEADER_ROW, bottom: HEADER_ROW, left: 0, right: cols - 1 }, 'blue') },
  { name: 'colour-clear-all', build: (rows, cols) => (t) => setRangeBackground(t, { top: HEADER_ROW, bottom: rows - 1, left: 0, right: cols - 1 }, null) },
  { name: 'merge-header-pair', build: (_r, cols) => (cols > 1 ? (t) => mergeRange(t, { top: HEADER_ROW, bottom: HEADER_ROW, left: 0, right: 1 }) : null) },
  { name: 'merge-body-pair-down', build: (rows) => (rows > 1 ? (t) => mergeRange(t, { top: 0, bottom: 1, left: 0, right: 0 }) : null) },
  { name: 'unmerge-first', build: () => (t) => unmergeRange(t, { top: HEADER_ROW, bottom: 0, left: 0, right: 0 }) },
  {
    // `copyCellRange` with `cut`: every selected cell that is not a span continuation is cleared.
    name: 'cut-range-all',
    build: (rows, cols) => (current) => {
      const range = expandRange(current, { top: HEADER_ROW, bottom: rows - 1, left: 0, right: cols - 1 });
      const spans = spanMatrix(current);
      let next = current;
      for (let row = range.top; row <= range.bottom; row++) {
        for (let col = range.left; col <= range.right; col++) {
          const raw = row === HEADER_ROW ? current.header[col] : current.rows[row]?.[col];
          if (raw === undefined || isRowSpan(raw) || spans[row + 1]?.[col]) continue;
          next = setCell(next, row, col, '');
        }
      }
      return next;
    },
  },
];

/** The corpus entries that get the full set of cell texts; the rest get `plain` and `pipe`. */
const TEXT_TABLES = new Set(['simple', 'escaped-pipe', 'code-with-pipe', 'cjk', 'emoji', 'surrogate', 'links-images', 'callout-note', 'windows-line-endings', 'merged-cols', 'meta-line']);

/* ---------------------------------------------------------------- fixture -- */

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'table-golden', 'golden.json');
const UPDATE = process.env.UPDATE_TABLE_GOLDEN === '1';
const stored: Record<string, string | null> = !UPDATE && existsSync(FIXTURE) ? JSON.parse(readFileSync(FIXTURE, 'utf8')) : {};
const fresh: Record<string, string | null> = {};

function check(key: string, actual: string | null): void {
  fresh[key] = actual;
  if (UPDATE) return;
  expect(Object.hasOwn(stored, key), `no golden entry for ${key}; run with UPDATE_TABLE_GOLDEN=1`).toBe(true);
  expect(actual).toBe(stored[key]);
}

/** Everything that is paste: table text pasted into the corpus' neighbourhoods. */
const PASTES: Record<string, string> = {
  'tsv-ish-markdown': '| a | b |\n| --- | --- |\n| 1 | 2 |',
  'with-meta': `${META}\n| a | b |\n| --- | --- |\n| 1 | 2 |`,
  'leading-blank-trailing-space': '\n| x | y |\n| - | - |\n| 1 | 2 |  \n\n',
  'not-a-table': 'just words\nmore words',
  'single-row': '| a | b |',
  'image-line': '![alt](pic.png)',
  'two-images': '![a](1.png)\n![[2.png]]',
};
const PASTE_DOCS: Record<string, { doc: string; at: (doc: string) => number }> = {
  'empty-doc': { doc: '', at: () => 0 },
  'after-text': { doc: 'hello world', at: (d) => d.length },
  'mid-text': { doc: 'hello world\n', at: () => 5 },
  'after-paragraph': { doc: 'one\ntwo\n\nthree\n', at: () => 3 },
  'blank-line-between': { doc: 'one\n\n\nthree\n', at: () => 5 },
  'doc-end-blank': { doc: 'one\n\n', at: (d) => d.length },
  'in-callout': { doc: '> [!NOTE]\n> body text\n', at: (d) => d.indexOf('body') + 4 },
  'in-callout-blank-line': { doc: '> [!NOTE]\n> a\n>\n> b\n', at: (d) => d.indexOf('>\n') + 1 },
};

describe('table golden bytes: operations', () => {
  for (const [name, doc] of Object.entries(CORPUS)) {
    const parsed = parseGfmTable(
      stateOf(doc).doc.toString(),
    );
    // The grid size the op builders aim at; read the same way the widget does.
    const state = stateOf(doc);
    const range = tableRangeAt(state.doc, ensureSyntaxTree(state, state.doc.length, 5000)!, tablePos(state));
    const source = range ? state.doc.sliceString(range.from, range.to) : '';
    const table = parseGfmTable(range?.prefix ? unquoteLines(source) : source) ?? parsed;
    const rows = table?.rows.length ?? 0;
    const cols = table?.header.length ?? 1;

    describe(name, () => {
      it('is recognised as a table block', () => {
        expect(range, 'tableRangeAt').not.toBeNull();
        expect(table, 'parseGfmTable').not.toBeNull();
        check(`${name}::shape`, `${rows}x${cols}${range?.prefix ? ` prefix=${JSON.stringify(range.prefix)}` : ''}`);
      });
      for (const op of OPS) {
        if (op.wide && !TEXT_TABLES.has(name)) continue;
        const mutate = op.build(rows, cols);
        if (!mutate) continue;
        it(op.name, () => check(`${name}::${op.name}`, runOp(doc, mutate)));
      }
    });
  }
});

describe('table golden bytes: source the document parser does not call a table', () => {
  // GFM wants the header and the delimiter row to have the same number of
  // cells. `parseGfmTable` is more lenient than the Lezer grammar, so such a
  // block is never drawn as a grid (no widget, no edit) although the serializer
  // could read it.
  it('delimiter row wider than the header: no block, but the serializer still reads it', () => {
    const doc = '| a |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n';
    const state = stateOf(doc);
    expect(tableRangeAt(state.doc, ensureSyntaxTree(state, state.doc.length, 5000)!, 0)).toBeNull();
    check('delimiter-wider::serialized', serializeGfmTable(parseGfmTable(doc)!));
  });
});

describe('table golden bytes: copy as markdown', () => {
  for (const [name, doc] of Object.entries(CORPUS)) {
    it(name, () => {
      const state = stateOf(doc);
      const range = tableRangeAt(state.doc, ensureSyntaxTree(state, state.doc.length, 5000)!, tablePos(state))!;
      const source = state.doc.sliceString(range.from, range.to);
      const table = parseGfmTable(range.prefix ? unquoteLines(source) : source)!;
      const rows = table.rows.length;
      const cols = table.header.length;
      check(`${name}::copy-all`, rangeClipboardText(table, { top: HEADER_ROW, bottom: rows - 1, left: 0, right: cols - 1 }));
      check(`${name}::copy-first-body-cell`, rows > 0 ? rangeClipboardText(table, { top: 0, bottom: 0, left: 0, right: 0 }) : null);
    });
  }
});

describe('table golden bytes: paste', () => {
  for (const [pname, text] of Object.entries(PASTES)) {
    it(`pastedTable: ${pname}`, () => check(`paste::${pname}::detect`, pastedTable(text)));
    for (const [dname, { doc, at }] of Object.entries(PASTE_DOCS)) {
      it(`tablePasteEdit: ${pname} into ${dname}`, () => {
        const state = EditorState.create({ doc });
        const table = pastedTable(text);
        if (!table) return check(`paste::${pname}::${dname}`, null);
        const pos = at(doc);
        const edit = tablePasteEdit(state.doc, pos, pos, table);
        const out = doc.slice(0, edit.from) + edit.insert + doc.slice(edit.to);
        check(`paste::${pname}::${dname}`, `${out}\n@caret=${edit.caret}`);
      });
    }
  }
});

describe('table golden bytes: round trip', () => {
  const seed = () => parseGfmTable('| a | b |\n| - | - |\n| 1 | 2 |')!;

  it('a cell that holds a backslash right before a pipe keeps it one escape and does not split', () => {
    const written = serializeGfmTable(setCell(seed(), 0, 0, 'x \\| y'));
    expect(written).toBe('| a      | b   |\n| ------ | --- |\n| x \\| y | 2   |');
    // The pipe was already escaped by its backslash: it reads back as the pipe it is, and the neighbour stays.
    expect(parseGfmTable(written)!.rows[0]).toEqual(['x | y', '2']);
    expect(serializeGfmTable(parseGfmTable(written)!)).toBe(written);
  });

  it('an escaped backslash followed by a real pipe is written with both escapes and reads back exactly', () => {
    const written = serializeGfmTable(setCell(seed(), 0, 0, 'x \\\\| y'));
    expect(written).toContain('x \\\\\\| y');
    expect(parseGfmTable(written)!.rows[0]).toEqual(['x \\\\| y', '2']);
  });

  it('a pipe in code, and a literal backslash pair, round-trip', () => {
    for (const cell of ['`a|b`', 'a \\\\ b', 'a | b', '| lead', 'trail |']) {
      const written = serializeGfmTable(setCell(seed(), 0, 0, cell));
      expect(parseGfmTable(written)!.rows[0], cell).toEqual([cell, '2']);
    }
  });

  it('a lone trailing backslash survives', () => {
    const written = serializeGfmTable(setCell(seed(), 0, 0, 'x\\'));
    expect(parseGfmTable(written)!.rows[0]).toEqual(['x\\', '2']);
  });

  it('every corpus entry that is a table reads back unchanged after one reformat (idempotent)', () => {
    for (const [name, doc] of Object.entries(CORPUS)) {
      const state = stateOf(doc);
      const range = tableRangeAt(state.doc, ensureSyntaxTree(state, state.doc.length, 5000)!, tablePos(state))!;
      const source = state.doc.sliceString(range.from, range.to);
      const once = serializeGfmTable(parseGfmTable(range.prefix ? unquoteLines(source) : source)!);
      expect(serializeGfmTable(parseGfmTable(once)!), name).toBe(once);
    }
  });

  it('column padding counts UTF-16 units, not display width (wide and astral characters misalign the pipes)', () => {
    const written = serializeGfmTable(parseGfmTable('| \u540d\u524d | n |\n| - | - |\n| \u{1F389}\u{1F389}\u{1F389} | 2 |')!);
    expect(written).toBe('| \u540d\u524d     | n   |\n| ------ | --- |\n| \u{1F389}\u{1F389}\u{1F389} | 2   |');
  });
});

describe('table golden fixture', () => {
  it('has no stale entries and no Cyrillic', () => {
    if (UPDATE) return;
    expect(Object.keys(stored).sort()).toEqual(Object.keys(fresh).sort());
    expect(readFileSync(FIXTURE, 'utf8')).not.toMatch(new RegExp('[\u0400-\u04FF]'));
  });

  it.runIf(UPDATE)('writes the fixture', () => {
    const sorted = Object.fromEntries(Object.entries(fresh).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    writeFileSync(FIXTURE, `${JSON.stringify(sorted, null, 1)}\n`);
  });
});
