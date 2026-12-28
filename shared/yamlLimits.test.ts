import { execFileSync } from 'node:child_process';
import * as yamlModule from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { parseBaseConfig } from './bases/index.js';
import { isFormParseError, parseFormFile } from './forms/codec.js';
import { matter } from './frontMatter.js';
import { isTableParseError, parseTableFile } from './tables/index.js';
import { isTableYamlParseError, parseTableYaml } from './tables/yaml.js';
import { loadYaml } from './yamlLimits.js';

const yaml = (yamlModule as unknown as { default?: typeof yamlModule }).default ?? yamlModule;
const load = (text: string) => loadYaml(yaml.load, text);
const list = (items: number, item: string) => `[${Array(items).fill(item).join(',')}]`;
/** Ten items a level: 10^levels items when every alias is written out. */
const tree = (levels: number) => `[&a1 ${list(10, '1')}${Array.from({ length: levels - 1 }, (_, i) => `,&a${i + 2} ${list(10, `*a${i + 1}`)}`).join('')}]`;
const long = 'x'.repeat(2_000);

describe('YAML aliases', () => {
  it('reads anchors, aliases and merge keys of an ordinary file', () => {
    const text = 'base: &base {team: Docs, tags: [a, b]}\npages:\n  - <<: *base\n    title: One\n  - <<: *base\n    title: Two\nagain: *base\n2024-05-01: due\n';
    expect(load(text)).toEqual(yaml.load(text));
    expect(matter(`---\n${text}---\nbody\n`, {}).data).toMatchObject({ again: { team: 'Docs', tags: ['a', 'b'] }, pages: [{ title: 'One', team: 'Docs' }, { title: 'Two' }] });
  });

  it('accepts a large text without aliases, whatever it holds', () => {
    for (const text of [list(100_000, '1'), list(50_000, '""'), list(50_000, '[[a]]'), `{${Array.from({ length: 20_000 }, (_, i) => `k${i}`).join(',')}}`, '- \n'.repeat(50_000), `a: ${long.repeat(100)}`]) {
      expect(load(text)).toEqual(yaml.load(text));
    }
  });

  const refused: Array<[string, string]> = [
    ['nested lists', `m: ${tree(5)}`],
    ['one long text many times', `s: &s ${long}\nm: ${list(1_000, '*s')}`],
    ['one long text as many keys', `s: &s ${long}\nm: ${list(1_000, '{*s : 1}')}`],
    ['one binary value many times', `s: &s !!binary ${'QUJD'.repeat(500)}\nm: ${list(1_000, '*s')}`],
    ['a value that holds itself', 'a: &a {b: [*a]}'],
    ['more levels than anybody writes, in few values', `a0: &a0 [1]\n${Array.from({ length: 120 }, (_, i) => `a${i + 1}: &a${i + 1} [*a${i}]`).join('\n')}`],
  ];
  it.each(refused)('refuses %s', (_, text) => {
    expect(() => load(text)).toThrow(/aliases stand for|nested too deeply/);
    expect(() => matter(`---\n${text}\n---\n`, {})).toThrow(/aliases stand for|nested too deeply/);
  });

  // js-yaml joins these into a string for every use, before there is a value to look at.
  it.each([
    ['a list', list(2_000, 'x'), 6_000],
    ['a list of long texts', `[&s ${long}, ${list(200, '*s').slice(1, -1)}]`, 1_000],
    ['a list of dates', list(200, '2024-05-01'), 1_500],
    ['a binary value', `!!binary ${'QUJD'.repeat(500)}`, 1_000],
  ])('stops while it parses when %s is used as a key again and again', (_, key, most) => {
    let nodes = 0;
    const text = `k: &k ${key}\nm: ${list(3_000, '{? *k : 1}')}`;
    const counting: Parameters<typeof loadYaml>[0] = (t, options) =>
      yaml.load(t, { ...options, listener(event, state) { nodes++; options.listener?.call(state, event, state); } });
    expect(() => loadYaml(counting, text)).toThrow(/aliases stand for/);
    expect(nodes, 'events until it stopped; the whole text has more than 18,000').toBeLessThan(most);
  });

  it('is refused by every reader: tables, table imports, forms, bases', () => {
    const table = parseTableFile(`---\nfolio: table\nversion: ${tree(5)}\n---\n`);
    const doc = parseTableYaml(`meta: {id: t, version: 1, rowIds: column}\ncolumns: [{id: c1, name: Topic, type: text, default: ${tree(5)}}]\nviews: []\nrows: []\n`);
    const form = parseFormFile(`---\nfolio: form\nversion: ${tree(5)}\n---\n`);
    expect(isTableParseError(table) && table.message).toBe('Malformed YAML frontmatter');
    expect(isTableYamlParseError(doc) && doc.message).toBe('Malformed YAML');
    expect(isFormParseError(form) && form.message).toBe('Malformed YAML frontmatter');
    expect(parseBaseConfig(`filters: {and: ${tree(5)}}\n`).error?.message).toContain('aliases stand for too much data');
  });

  it('is counted wherever YAML is loaded', () => {
    const loads = execFileSync('git', ['grep', '-hoE', String.raw`.{0,9}yaml\.(load|loadAll|safeLoad)[^A-Za-z]`, '--', '*.ts', '*.tsx', ':!*.test.ts', ':!*.test.tsx'], { encoding: 'utf8' });
    expect(new Set(loads.trim().split('\n'))).toEqual(new Set(['loadYaml(yaml.load,']));
    // Nobody imports `load` by its name, which the search above would miss.
    const imports = execFileSync('git', ['grep', '-hE', `(from|import|require)[ (]*['"]js-yaml['"]`, '--', '*.ts', '*.tsx', ':!*.test.ts', ':!*.test.tsx'], { encoding: 'utf8' });
    expect(imports.split('\n').filter((line) => line && !/^import (type \{ LoadOptions \}|\* as yaml(Module|NS)) from 'js-yaml';$/.test(line) && !/^ *(\*|\/\/)/.test(line))).toEqual([]);
  });
});
