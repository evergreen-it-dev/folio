import { describe, expect, it } from 'vitest';
import { lineChanges, unpaddedLineChanges } from './model/line-changes';
import { parseGfmTable, serializeGfmTable } from './model/gfm-table';
import { quoteLines } from '../live-decorations';

/** Applies changes the way CodeMirror does: all against the old text, in array order. */
function apply(text: string, changes: ReturnType<typeof lineChanges>): string {
  let out = '';
  let at = 0;
  for (const c of changes) {
    out += text.slice(at, c.from) + c.insert;
    at = c.to;
  }
  return out + text.slice(at);
}

function check(oldText: string, newText: string) {
  const changes = lineChanges(oldText, newText);
  expect(apply(oldText, changes)).toBe(newText);
  // changes never overlap and are sorted
  for (let i = 1; i < changes.length; i++) expect(changes[i].from).toBeGreaterThanOrEqual(changes[i - 1].to);
  return changes;
}

describe('lineChanges', () => {
  it('no change, no changes', () => {
    expect(lineChanges('a\nb', 'a\nb')).toEqual([]);
  });

  it('replaces only the line that differs', () => {
    const c = check('| a | b |\n| - | - |\n| 1 | 2 |\n', '| a | b |\n| - | - |\n| 1 | 3 |\n');
    expect(c).toHaveLength(1);
    expect(c[0].insert).toBe('3'); // only the character that differs
  });

  it('inserts a row at the start, middle and end', () => {
    const base = 'h\nr1\nr2\n';
    expect(check(base, 'new\nh\nr1\nr2\n')).toEqual([{ from: 0, to: 0, insert: 'new\n' }]);
    expect(check(base, 'h\nr1\nnew\nr2\n')).toEqual([{ from: 5, to: 5, insert: 'new\n' }]);
    expect(check(base, 'h\nr1\nr2\nnew\n')).toEqual([{ from: 8, to: 8, insert: 'new\n' }]);
  });

  it('inserts after the last line when the text has no trailing newline', () => {
    expect(check('h\nr1', 'h\nr1\nnew')).toEqual([{ from: 4, to: 4, insert: '\nnew' }]);
  });

  it('deletes a row at the start, middle and end', () => {
    const base = 'h\nr1\nr2\n';
    expect(check(base, 'r1\nr2\n')).toEqual([{ from: 0, to: 2, insert: '' }]);
    expect(check(base, 'h\nr2\n')).toEqual([{ from: 2, to: 5, insert: '' }]);
    expect(check(base, 'h\nr1\n')).toEqual([{ from: 5, to: 8, insert: '' }]);
    expect(check('h\nr1', 'h')).toEqual([{ from: 1, to: 4, insert: '' }]);
  });

  it('a padding change becomes a small insertion of spaces', () => {
    const old = '| a | b |\n| - | - |\n| 1 | 2 |\n';
    const next = '| a  | b |\n| -- | - |\n| 1  | 2 |\n';
    const c = check(old, next);
    expect(c).toHaveLength(3);
    for (const x of c) expect(x.to - x.from).toBeLessThanOrEqual(1);
    expect(c.map((x) => x.insert)).toEqual([' ', '-', ' ']);
  });

  it('trims per cell: no change spans a pipe when both lines have the same number of pipes', () => {
    const old = '| h0 | h1 | h2 |\n| a0 | a1 | a2 |\n';
    const next = '| h0     | h1 | h2 |\n| THEIRS | a1 | a2 |\n';
    const c = check(old, next);
    for (const x of c) expect(old.slice(x.from, x.to)).not.toContain('|');
    // the old cell text stays where it was: the change is padding plus the cell's own text
    expect(c.every((x) => x.insert.indexOf('|') === -1)).toBe(true);
  });

  it('a pipe count that differs replaces the whole line, never reusing characters of neighbouring cells', () => {
    const old = '| a | b | c |\n| 1 | b2 | 3 |\n';
    const colDeleted = '| a | c |\n| 1 | 3 |\n';
    const c = check(old, colDeleted);
    expect(c).toEqual([
      { from: 0, to: 13, insert: '| a | c |' },
      { from: 14, to: 28, insert: '| 1 | 3 |' },
    ]);
  });

  it('keeps the result exact with escaped pipes and pipes in code, where the split is uneven', () => {
    const pairs: Array<[string, string]> = [
      ['| a \\| b | c |', '| a | b | c |'],
      ['| `x|y` | c |', '| `x` | c |'],
      ['| a | b |', '| a \\| b | c |'],
      ['| `a|b` |', '| `a\\|b` |'],
      ['| a\\|b | `c|d` | e |', '| a\\|b | `c|d` | f |'],
    ];
    for (const [o, n] of pairs) {
      check(o + '\nz', n + '\nz');
      const c = check(o, n);
      if (o.split('|').length !== n.split('|').length) expect(c).toEqual([{ from: 0, to: o.length, insert: n }]);
    }
  });

  it('never splits a surrogate pair at a trim boundary', () => {
    const cases: Array<[string, string]> = [
      ['x😀y\nq', 'x😁y\nq'], // same high surrogate, different low
      ['x😀\nq', 'x😁\nq'],
      ['😀x\nq', '😁x\nq'], // same low surrogate after a different high
      ['a\u{1F600}\nq', 'a\u{1F680}\u{1F600}\nq'],
      ['名前\nq', '名字前\nq'],
      ['e\u0301x\nq', 'e\u0300x\nq'], // combining mark
      ['e\u0301\nq', 'e\nq'],
    ];
    for (const [o, n] of cases) {
      const c = check(o, n);
      for (const x of c) {
        for (const pos of [x.from, x.to]) {
          const lo = o.charCodeAt(pos);
          expect(lo >= 0xdc00 && lo <= 0xdfff && pos > 0 && o.charCodeAt(pos - 1) >= 0xd800 && o.charCodeAt(pos - 1) <= 0xdbff).toBe(false);
        }
        expect(x.insert.length === 0 || !(x.insert.charCodeAt(0) >= 0xdc00 && x.insert.charCodeAt(0) <= 0xdfff)).toBe(true);
      }
    }
  });

  it('keeps untouched lines out of the changes when a width change touches every row', () => {
    const old = '| a | b |\n| - | - |\n| 1 | 2 |\n';
    const next = '| a  | b |\n| -- | - |\n| 1  | 2 |\n';
    expect(check(old, next)).toHaveLength(3); // one small change per line
    const sep = 'x\n| - |\ny\n| - |\nz\n';
    const sep2 = 'X\n| - |\nY\n| - |\nZ\n';
    expect(check(sep, sep2)).toHaveLength(3); // the repeated separator rows stay
  });

  it('handles empty lines, CJK and surrogate pairs on whole lines', () => {
    const old = '| 名前 | 😀 |\n\n| 𝒳 | 2 |\n';
    const next = '| 名前 | 😀😀 |\n\n| 𝒳 | 2 |\n';
    const c = check(old, next);
    expect(c).toHaveLength(1);
    expect(c[0].insert).toBe('😀');
    check('a\n\nb', 'a\nb');
    check('a\nb', 'a\n\nb');
  });

  it('works on serialized tables, quoted and with a meta line', () => {
    const src = '[//]: # (folio-table: bg=A1:red)\n| a | b |\n| - | - |\n| 1 | 2 |\n';
    const table = parseGfmTable(src);
    expect(table).not.toBeNull();
    const text = serializeGfmTable(table!);
    const edited = serializeGfmTable({ ...table!, rows: table!.rows.map((r, i) => (i === 0 ? r.map((x) => x + 'xxxx') : r)) });
    for (const prefix of ['', '> ']) {
      const o = quoteLines(text, prefix);
      const n = quoteLines(edited, prefix);
      const c = check(o, n);
      expect(c.length).toBeGreaterThan(0);
      expect(text.split('\n')[0]).toContain('folio-table');
      expect(c[0].from).toBeGreaterThanOrEqual(o.indexOf('\n') + 1); // the meta line stays out
    }
  });

  it('matches random edits', () => {
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
    const words = ['a', 'b', '', '😀', '😁', '名', 'a', 'a😀', '😀a', 'e\u0301', 'ab'];
    for (let t = 0; t < 300; t++) {
      const mk = () => Array.from({ length: rnd(7) }, () => words[rnd(words.length)]).join('\n');
      check(mk(), mk());
    }
  });
});

describe('unpaddedLineChanges', () => {
  const old = ['| a   | b |', '| --- | --- |', '| xx  | y |'].join('\n');

  it('changes only the cell that changed and keeps its width while the text fits', () => {
    const next = ['| a   | b |', '| --- | --- |', '| xxx | y |'].join('\n');
    const changes = unpaddedLineChanges(old, next);
    expect(changes).toHaveLength(1);
    const applied = apply(old, changes);
    expect(applied).toBe(['| a   | b |', '| --- | --- |', '| xxx | y |'].join('\n'));
  });

  it('grows the cell by what it needs and leaves the other rows unpadded', () => {
    const next = ['| a      | b |', '| ------ | --- |', '| xxxxxx | y |'].join('\n');
    const changes = unpaddedLineChanges(old, next);
    const applied = apply(old, changes);
    expect(applied.split('\n')[0]).toBe('| a   | b |');
    expect(applied.split('\n')[2]).toBe('| xxxxxx | y |');
  });

  it('falls back to the line diff when the shape changes', () => {
    const next = [...old.split('\n'), '| z | w |'].join('\n');
    expect(unpaddedLineChanges(old, next)).toEqual(lineChanges(old, next));
  });
});
