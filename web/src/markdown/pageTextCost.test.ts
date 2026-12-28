/**
 * Whoever may write a page, a guest with an edit link too, chooses what runs on the main thread of every reader: the
 * work must follow the length of the text. `vm` is here only because its time limit also ends a loop that never returns.
 */
import * as vm from 'node:vm';
import { Text } from '@codemirror/state';
import type { Element, Root } from 'hast';
import { GFM, parser } from '@lezer/markdown';
import { describe, expect, it, vi } from 'vitest';
import { computeTodoRanges } from '../editor/todo-highlight';
import { parseGfmTable } from '../editor/table/model/gfm-table';
import { renderMarkdownToHtml } from './pipeline';
import { rehypeTableExtensions } from './tableExtensions';
import { createTodoCursor, rehypeTodoMarks } from './todoMarks';
import { extractTodos } from './todos';

vi.setConfig({ testTimeout: 60_000 });

function within<T>(ms: number, run: () => T): T {
  return vm.runInNewContext('run()', { run }, { timeout: ms }) as T;
}

/** Runs harmless text of the same length first, so that a slow machine gets more time. */
function withinLikeControl<T>(run: () => T, control: () => unknown): T {
  control(); // compiled and warm before it is timed
  const start = performance.now();
  control();
  return within(Math.ceil(1_000 + 3 * (performance.now() - start)), run);
}

const render = (markdown: string) => renderMarkdownToHtml(markdown, { space: 'engineering', pagePath: 'notes/page.md' });

describe('a table with a very long column name in its metadata line', () => {
  for (const key of [`${'A'.repeat(300)}1`, `H${'A'.repeat(300)}`]) {
    const line = `[//]: # (folio-table: bg=${key}:blue,B1:red)`;
    it(`is shown and can be edited (${key.slice(0, 2)}...)`, () => {
      render('warm-up');
      const table = '| Name | Role |\n| --- | --- |\n| Ada | Lead |\n';
      expect(within(2_000, () => render(`${line}\n\n${table}`))).toContain('folio-bg-red');
      expect(within(2_000, () => render(table.replace('| Ada', `${line}\n| Ada`)))).toContain('folio-bg-red');
      expect(within(2_000, () => parseGfmTable(`${line}\n\n${table}`))?.attrs?.bg).toEqual({ B1: 'red' });
    });
  }
});

describe('a table with 10,000 metadata lines', () => {
  const page = (key: (i: number) => string) => `| Name |\n| --- |\n${Array.from({ length: 10_000 }, (_, i) => `[//]: # (folio-table: bg=${key(i)}:red)`).join('\n')}\n| Ada |`;
  const text = page((i) => `A${i + 1}`);
  const control = page(() => 'A1');

  it('can be edited', () => {
    const table = withinLikeControl(() => parseGfmTable(text), () => parseGfmTable(control));
    expect(Object.keys(table!.attrs!.bg)).toHaveLength(10_000);
    expect(table!.rows).toEqual([['Ada']]);
  });

  it('is shown', () => {
    // The tree the parser makes, without the parser: it is slow on a long table by itself.
    const extend = (value: string) => () => {
      const element = (tagName: string, children: Element['children']): Element => ({ type: 'element', tagName, properties: {}, children });
      const table = element('table', [
        element('thead', [element('tr', [element('th', [])])]),
        element('tbody', Array.from({ length: 10_001 }, () => element('tr', [element('td', [])]))),
      ]);
      table.position = { start: { line: 1, column: 1 }, end: { line: 10_003, column: 1 } };
      rehypeTableExtensions()({ type: 'root', children: [table] }, { value });
      return JSON.stringify(table.children[1]);
    };
    expect(withinLikeControl(extend(text), extend(control))).toBe('{"type":"element","tagName":"tbody","properties":{},"children":[{"type":"element","tagName":"tr","properties":{},"children":[{"type":"element","tagName":"td","properties":{"className":["folio-bg-red"]},"children":[]}]}]}');
  });
});

describe('an HTML block with 200,000 characters of openings that never close', () => {
  for (const opening of ['<', '<!--']) {
    it(`is read for the TODO list (${opening})`, () => {
      const page = (unit: string) => `<div>TODO\n${unit.repeat(200_000 / unit.length)}\n\nTODO`;
      const todos = withinLikeControl(() => extractTodos(page(opening)), () => extractTodos(page('x'.repeat(opening.length))));
      expect(todos.map((todo) => todo.index)).toEqual([1]);
    });
  }
});

describe('a link text of 6,000 at signs and dots', () => {
  const page = (unit: string) => `TODO [${unit.repeat(3_000)} end](https://example.com)\n`;
  it('is shown', () => {
    expect(withinLikeControl(() => render(page('@.')), () => render(page('xx')))).toContain('folio-todo');
  });
  it('is read for the TODO list', () => {
    expect(withinLikeControl(() => extractTodos(page('@.')), () => extractTodos(page('xx')))).toHaveLength(1);
  });
});

describe('a page of very many TODOs', () => {
  for (const [what, end, count] of [['40,000 lines of one paragraph', '\n', 40_000], ['20,000 paragraphs', '\n\n', 20_000]] as const) {
    it(`lists ${what}`, () => {
      const list = (word: string) => () => extractTodos(`${word}${end}`.repeat(count));
      const todos = withinLikeControl(list('TODO'), list('todo'));
      expect(todos).toHaveLength(count);
      expect(todos[count - 1]).toEqual({ text: 'TODO', assignees: [], pos: (count - 1) * (4 + end.length), index: count - 1 });
    });
  }

  it('lists one line of which 100,000 mentions are spread over 10,000 pieces of text', () => {
    const list = (sign: string) => () => extractTodos(`TODO ${`${`${sign}ann `.repeat(10)}<b>`.repeat(10_000)}`);
    expect(withinLikeControl(list('@'), list('#'))[0].assignees).toEqual(['ann']);
  });

  it('marks them in the reading view', () => {
    const mark = (word: string) => () => {
      const children = Array.from({ length: 80_000 }, (): Element['children'] => [{ type: 'text', value: `${word} x` }, { type: 'element', tagName: 'br', properties: {}, children: [] }]).flat();
      const tree: Root = { type: 'root', children: [{ type: 'element', tagName: 'p', properties: {}, children }] };
      rehypeTodoMarks(createTodoCursor())(tree);
      return (tree.children[0] as Element).children.length;
    };
    expect(withinLikeControl(mark('TODO'), mark('todo'))).toBe(240_000);
  });

  const highlight = (source: string) => {
    const doc = Text.of([source]);
    const tree = parser.configure(GFM).parse(source);
    return () => computeTodoRanges({ doc, tree, ranges: [{ from: 0, to: doc.length }] }).length;
  };
  it('highlights them in the editor when they are one word', () => {
    const control = highlight(Array(20_000).fill('TODO').join(' '));
    expect(withinLikeControl(highlight(Array(20_000).fill('TODO').join('@')), control)).toBe(20_000);
    expect(withinLikeControl(highlight(`${Array(20_000).fill('TODO').join('@')}.x`), control)).toBe(0); // now an address
  });
  it('highlights them in the editor between code spans', () => {
    expect(withinLikeControl(highlight('`TODO` TODO '.repeat(40_000)), highlight('"TODO" todo '.repeat(40_000)))).toBe(40_000);
  });
});
