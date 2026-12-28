/**
 * What one base may cost the server. A base is evaluated on the event loop, and a viewer may send any source up to 256 KB
 * as a preview, so its budget has to cover the size of the values and the work inside a single operation too, not only
 * the number of evaluated nodes. Counted by nodes alone, most sources here spend a few thousand of the 3,000,000.
 *
 * Real server process, a viewer with a read-only API token. A bounded evaluation answers in well under a second, with a
 * value or an error; the limit below leaves room for a busy machine.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BaseQueryResponse, BaseSourceResponse } from '../../shared/bases/types.js';
import { BASE_MAX_BYTES } from '../../shared/bases/types.js';
import { SESSION_COOKIE_NAME } from '../auth/session.js';
import * as authStore from '../auth/store.js';
import { setUpTestSchema } from '../db/testSchema.js';
import { serverProcess } from '../serverProcessKit.js';

const ANSWER_WITHIN_MS = 5_000;

type Formulas = Record<string, string>;
const X = { order: ['formula.x'] };

/** A `.base` source (JSON is YAML) with one table view. */
const source = (formulas: Formulas, view: Record<string, unknown> = X, rest: Record<string, unknown> = {}) =>
  JSON.stringify({ ...rest, formulas, views: [{ type: 'table', name: 'T', ...view }] });

/** `f0` = `first`, and every next formula is made from the names of the ones before it. */
function chain(steps: number, first: string, next: (previous: string, beforeThat: string) => string): Formulas {
  const out: Formulas = { f0: first };
  for (let i = 1; i <= steps; i++) out[`f${i}`] = next(`formula.f${i - 1}`, `formula.f${Math.max(0, i - 2)}`);
  return out;
}

/** What a module script prints, run in a process of its own with a heap of 90 MB. Rejects when that is not enough. */
async function inSmallHeap(script: string): Promise<string> {
  const { stdout } = await promisify(execFile)(process.execPath, ['--max-old-space-size=90', '--import', 'tsx', '--input-type=module', '-e', script], { cwd: process.cwd() });
  return stdout.trim();
}

describe('one base cannot hold or end the server', () => {
  let teardownSchema: (() => Promise<void>) | undefined;
  let server: Awaited<ReturnType<typeof serverProcess>> | undefined;
  let space: string;
  let owner: Record<string, string>;
  let reader: Record<string, string>;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const stamp = Date.now();
    const user = (name: string) => authStore.createUser({ email: `base-cost-${name}-${stamp}@example.com`, name, passwordHash: 'x', isAdmin: false });
    const [o, v] = [await user('owner'), await user('viewer')];
    owner = { cookie: `${SESSION_COOKIE_NAME}=${(await authStore.createSession(o.id)).token}` };
    reader = { authorization: `Bearer ${(await authStore.createApiToken(v.id, 'reads', ['read'])).token}` };
    server = await serverProcess({ heapMb: 512 });
    await server.ensure();
    space = JSON.parse((await server.request('POST', '/api/spaces', owner, { name: `Base cost ${stamp}` })).text).slug;
    await authStore.setMembership(space, v.id, 'viewer');
    expect((await server.request('POST', '/api/pages', owner, { space, parentPath: '', title: 'Alpha' })).status).toBe(201);
    // The same token may not write anything.
    expect((await server.request('POST', '/api/pages', reader, { space, parentPath: '', title: 'Beta' })).status).toBe(403);
  }, 120_000);

  beforeEach(() => server!.ensure(), 90_000);

  afterAll(async () => {
    await server?.close();
    await teardownSchema?.();
  }, 60_000);

  async function preview(text: string): Promise<BaseQueryResponse> {
    expect(text.length).toBeLessThanOrEqual(BASE_MAX_BYTES);
    const res = await server!.request('POST', `/api/spaces/${space}/base/preview`, reader, { source: text }, ANSWER_WITHIN_MS);
    expect(res.status, res.text.slice(0, 300)).toBe(200);
    return JSON.parse(res.text);
  }

  it('answers an ordinary base with formulas that read each other', async () => {
    const r = await preview(source({ ...chain(3, '[1]', (p) => `${p} + ${p}`), x: 'formula.f3.sum()' }));
    expect(r.rows[0].cells['formula.x']).toEqual({ t: 'number', v: 8 });
  });

  it.each([
    ['a chain of formulas', { ...chain(27, '[1]', (p) => `${p} + ${p}`), x: 'formula.f27.slice(0, 1)' }],
    ['reduce', { x: `"${'a'.repeat(27)}".split("").reduce(acc + acc, [1]).slice(0, 1)` }],
    ['a list for each item of a list', { x: '"x".repeat(100000).split("").map("x".repeat(100000).split("")).slice(0, 0)' }],
  ])('lists do not fill the memory: %s', async (_name, formulas) => {
    await preview(source(formulas));
  }, 30_000);

  it('formulas that each read the two before them are checked once each, not once per path', async () => {
    const formulas = chain(40, '1', (p, q) => `${p} + ${q}`);
    // As a sort key the same formulas are evaluated but not checked first: the evaluation itself is cheap.
    expect((await preview(source(formulas, { order: ['file.name'], sort: [{ property: 'formula.f40' }] }))).rows.length).toBeGreaterThan(0);
    const r = await preview(source(formulas, { order: ['formula.f40'] }));
    expect(r.rows[0].cells['formula.f40']).toEqual({ t: 'number', v: 267_914_296 });
  }, 30_000);

  // Six texts of up to 500 MB: each formula value is kept until the query ends.
  const six = (text: (i: number) => string): Formulas => ({
    ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`s${i}`, text(i)])),
    x: `[${Array.from({ length: 6 }, (_, i) => `formula.s${i}`).join(', ')}].slice(0, 0)`,
  });
  it('repeat and join refuse a text over the length limit', async () => {
    for (const expr of ['"b".repeat(200000)', '["b".repeat(100000), "b".repeat(100000)].join("")']) {
      expect((await preview(source({ x: expr }))).rows[0].cells['formula.x'], expr).toEqual({ t: 'error', v: 'text too long' });
    }
  });
  it.each([
    ['replace', six((i) => `"ab".repeat(2500).replace("a", "\u044f${i}".repeat(50000))`)],
    ['toString of a list', { big: '"b".repeat(100000)', ...six((i) => `"a".repeat(${2000 + i}).split("").map(formula.big).toString()`) }],
  ])('%s refuses a text over the length limit too', async (_name, formulas) => {
    await preview(source(formulas));
  }, 30_000);

  it('replace refuses a text over the length limit before it is built, with a regular expression too', async () => {
    // More than 300 MB each. One text above the heap limit does not end the process, so this looks at what it took.
    const out = await inSmallHeap(`
      const { makeBudget, rowEvaluator } = await import('./shared/bases/evaluate.ts');
      const text = '"\\u044f".repeat(90000)';
      for (const expr of ['"ab".repeat(3000).replace("b", ' + text + ')', '"a".repeat(2000).replace(/a/g, "$&" + ' + text + ')']) {
        try { rowEvaluator({ properties: {} }, { formulas: {}, dateKeys: new Set(), budget: makeBudget() }).eval(expr); } catch (err) { console.log(err.message); }
      }
      console.log(process.resourceUsage().maxRSS < 300_000 ? 'small' : 'large');`);
    expect(out).toBe('text too long\ntext too long\nsmall');
  }, 30_000);

  // A row is evaluated in no time, the answer repeats its values.
  const columns = (n: number, expr: string): [Formulas, Record<string, unknown>] => [
    { big: '"b".repeat(99000)', ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`x${i}`, expr])) },
    { order: Array.from({ length: n }, (_, i) => `formula.x${i}`) },
  ];
  it.each([
    ['lists in lists', { l0: '"x".repeat(200).split("")', l1: 'formula.l0.map(formula.l0)', l2: 'formula.l0.map(formula.l1)', l3: 'formula.l0.map(formula.l2)', x: 'formula.l3' }, X],
    ['a long text in many cells', ...columns(60, '"x".repeat(200).split("").map(formula.big)')],
    ['a long text in the message of an error', ...columns(3000, 'number(formula.big)')],
    ['a list in the message of an error', { ...chain(27, '["a"]', (p) => `[${p}, ${p}]`), x: 'duration(formula.f27)' }, X],
    ['a long view name in many warnings', {}, { name: 'n'.repeat(120_000), filters: { and: Array.from({ length: 12_000 }, (_, i) => `(${i}`) } }],
  ])('the answer does not fill the memory: %s', async (_name, formulas, view) => {
    await preview(source(formulas, view));
  }, 30_000);

  // No row matches, so nothing is evaluated: the names and columns alone.
  const names = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
  const unknown = `${'z'.repeat(100_000)}()`;
  it.each([
    ['many columns that read a formula with a long unknown function', source({ y: unknown, ...Object.fromEntries(names(4000, 'x').map((k) => [k, 'formula.y'])) }, { order: names(4000, 'formula.x') }, { filters: 'false' })],
    ['many summaries with a long unknown function', source({}, { order: names(4000, 'c'), summaries: Object.fromEntries(names(4000, 'c').map((k) => [k, 'S'])) }, { filters: 'false', summaries: { S: unknown } })],
    // Bell characters: two characters each in the file, six in the answer.
    ['a view name of control characters in many warnings', `views: [{type: table, name: "${'\\a'.repeat(90_000)}", filters: {and: [${'"(",'.repeat(440)}]}}]`],
    ['many control characters', source({ x: '"x".repeat(200).split("").map("\u0001".repeat(50000))' })],
  ])('the head and the encoding of the answer are bounded too: %s', async (_name, text) => {
    expect(JSON.stringify(await preview(text)).length).toBeLessThan(5_000_000);
  }, 30_000);

  const aliases = `k0: &k0 a\n${Array.from({ length: 26 }, (_, i) => `k${i + 1}: &k${i + 1} {and: [*k${i}, *k${i}]}\n`).join('')}`;
  it.each([
    ['filters', `${aliases}filters: *k26\n`],
    ['an unknown key of a view', `${aliases}views: [{type: table, name: T, other: *k26}]\n`],
    ['a list that holds itself', 'views: [{type: table, name: T, other: &a [*a]}]\n'],
    ['many views', `v: &v {type: table, name: "${'n'.repeat(100_000)}"}\nviews: [${Array(4000).fill('*v').join(',')}]\n`],
  ])('YAML aliases do not multiply a base: %s', async (_name, text) => {
    expect((await preview(text)).error?.message).toMatch(/aliases|nested too deeply/);
    // Neither is it stored, by which every reader would get it.
    const created = await server!.request('POST', '/api/pages', owner, { space, parentPath: '', title: `Aliases ${Date.now()}`, kind: 'base', base: text }, ANSWER_WITHIN_MS);
    expect(created.status, created.text.slice(0, 300)).toBe(400);
  }, 30_000);

  it.each([
    ['unique', { x: '"x".repeat(50000).split("").map(index).unique().slice(0, 1)' }],
    ['max of the same list many times', { l: '"x".repeat(100000).split("").map(1)', x: `max(${Array(2000).fill('formula.l').join(', ')})` }],
    ['contains inside filter', { l: '"x".repeat(50000).split("").map(index)', x: 'formula.l.filter(formula.l.contains(value)).slice(0, 1)' }],
  ])('comparing the items of a long list with each other is bounded: %s', async (_name, formulas) => {
    // The list alone is no problem.
    expect((await preview(source({ x: '"x".repeat(50000).split("").map(index).slice(0, 1)' }))).rows[0].cells['formula.x']).toEqual({ t: 'list', v: [{ t: 'number', v: 0 }] });
    await preview(source(formulas));
  }, 30_000);

  it('a long chain of operators next to a regular expression does not switch its time limit off', async () => {
    const slowMatch = `/(a|a)*b/.matches("${'a'.repeat(32)}")`;
    const view = { order: ['file.name'], sort: [{ property: 'formula.x' }] };
    expect((await preview(source({ x: `if(false, 1 + 1, ${slowMatch})` }, view))).error?.message).toContain('too expensive');
    const hidden = await preview(source({ x: `if(false, ${'1+'.repeat(20_000)}1, ${slowMatch})` }, view));
    expect(hidden.error?.message).toContain('too expensive');
  }, 30_000);

  it('many previews with different long expressions do not add up in memory', async () => {
    const sum = Array(25).fill('1').join('+');
    const text = (i: number) => source({ x: `if(true, ${i}, [${Array(4800).fill(sum).join(',')}])` });
    for (let i = 0; i < 60; i++) await preview(text(0));
    for (let i = 1; i <= 60; i++) await preview(text(i));
  }, 120_000);

  it('a short expression does not keep the file it came from in memory', async () => {
    // 500 files of 250 KB, one short formula in each, in a process with 90 MB.
    const out = await inSmallHeap(`
      const { parseBaseConfig } = await import('./shared/bases/parse.ts');
      const { parseExpr } = await import('./shared/bases/expr.ts');
      for (let i = 0; i < 500; i++) {
        const text = Buffer.from('# ' + i + 'x'.repeat(250000) + '\\nformulas:\\n  x: status == "some value ' + i + '"').toString();
        parseExpr(parseBaseConfig(text).config.formulas.x);
      }
      console.log('done');`);
    expect(out).toBe('done');
  }, 60_000);

  const nested = (levels: number, first: string) => chain(levels, first, (p) => `[${p}, ${p}]`);
  it.each([
    ['comparing it', { ...nested(30, '[1]'), x: 'formula.f30 == formula.f30' }, 'too expensive'],
    ['flattening it', { ...nested(30, '[]'), x: 'formula.f30.flat()' }, 'too expensive'],
    ['writing it as text', { ...nested(30, '[]'), x: 'formula.f30.toString()' }, 'text too long'],
    ['writing an object as text', { ...chain(30, '{"a": 1}', (p) => `{"a": ${p}, "b": ${p}}`), x: 'formula.f30.toString()' }, 'text too long'],
  ])('a list that holds the same list twice, 30 levels deep, is not walked once per path: %s', async (_name, formulas, answer) => {
    const r = await preview(source(formulas));
    expect(JSON.stringify(r.error ?? r.rows[0].cells['formula.x'])).toContain(answer);
  }, 30_000);

  it.each([
    ['duration()', 'duration("1".repeat(99000))'],
    ['a text added to a date', 'now() + "1".repeat(99000)'],
    ['a date format with many brackets', 'now().format("[".repeat(99000)).slice(0, 1)'],
    ['a folder name with many slashes', `file.inFolder("a" + "/".repeat(99000) + "a")`],
  ])('a built-in pattern takes linear time on a long text: %s', async (_name, expr) => {
    expect((await preview(source({ x: expr }))).error).toBeUndefined();
  }, 30_000);

  it.each([
    ['inFolder', `file.inFolder("a${'/'.repeat(250_000)}a")`],
    ['file.folder', `file.folder == "a${'/'.repeat(250_000)}a"`],
  ])('a filter that becomes SQL takes linear time on a long text: %s', async (_name, filters) => {
    expect((await preview(source({}, { order: ['file.name'] }, { filters }))).error).toBeUndefined();
  }, 30_000);

  it('turning very many conditions into SQL is under the time limit too', async () => {
    await preview(source({}, { order: ['file.name'] }, { filters: { and: Array(64_000).fill('a') } }));
  }, 30_000);

  it('saving a base whose top-level key holds a long run of spaces takes linear time', async () => {
    const created = await server!.request('POST', '/api/pages', owner, { space, parentPath: '', title: `Spaces ${Date.now()}`, kind: 'base' });
    expect(created.status, created.text).toBe(201);
    const url = `/api/pages/${JSON.parse(created.text).id}/base`;
    const read = async () => JSON.parse((await server!.request('GET', `${url}/source`, owner)).text) as BaseSourceResponse;
    const save = async (key: string) => {
      const stored = await server!.request('PUT', url, owner, { etag: (await read()).etag, source: `${key}: 1\nviews:\n  - type: table\n    name: T\n` });
      expect(stored.status, stored.text.slice(0, 300)).toBe(200);
      const { etag, config } = await read();
      const res = await server!.request('PUT', url, owner, { etag, config: { ...config, formulas: { x: '1' } } }, ANSWER_WITHIN_MS);
      expect(res.status, res.text.slice(0, 300)).toBe(200);
    };
    await save(`a${'b'.repeat(250_000)}c`); // as long, no spaces
    await save(`a${' '.repeat(250_000)}c`);
  }, 60_000);

  it('a page with a long path in very many cells does not fill the memory', async () => {
    // The last test: the others count on short paths.
    const parentPath = Array.from({ length: 9 }, (_, i) => `long-${i}-${'p'.repeat(95)}`).join('/');
    const created = await server!.request('POST', '/api/pages', owner, { space, parentPath, title: 'Deep' });
    expect(created.status, created.text.slice(0, 300)).toBe(201);
    const list = '"x".repeat(200).split("")';
    const columns = Array.from({ length: 12 }, (_, i) => `x${i}`);
    const of = (n: number) => source({ l: `${list}.slice(0, ${n}).map(file)`, m: `${list}.slice(0, ${n}).map(formula.l)`, ...Object.fromEntries(columns.map((c) => [c, 'formula.m'])) }, { order: columns.map((c) => `formula.${c}`) }, { filters: 'file.path.startsWith("long-0")' });
    const few = await preview(of(2));
    expect(few.rows[0].cells['formula.x0']).toMatchObject({ t: 'list', v: [{ t: 'list', v: [{ t: 'link', path: JSON.parse(created.text).path }, {}] }, {}] });
    expect((await preview(of(200))).error?.message).toContain('too expensive');
  }, 30_000);
});
