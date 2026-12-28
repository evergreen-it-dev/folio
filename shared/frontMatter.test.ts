import { execFileSync } from 'node:child_process';
import grayMatter from 'gray-matter';
import { describe, expect, it } from 'vitest';
import { matter } from './frontMatter.js';

const ran = globalThis as { frontMatterRan?: boolean };

describe('front matter is data, never code', () => {
  for (const open of ['---js', '---javascript', '--- js', '---JS', '\uFEFF---js', '---js ']) {
    it(`does not run a block opened with ${JSON.stringify(open)}`, () => {
      const text = `${open}\n{ icon: (globalThis.frontMatterRan = true, 'x') }\n---\nbody\n`;
      for (const parsed of [matter(text), matter(text, {})]) expect(parsed).toEqual({ data: {}, content: text.replace('\uFEFF', '') });
      expect(matter.stringify(text, { id: 'a' })).toBe(`---\nid: a\n---\n${text.replace('\uFEFF', '')}`);
      expect(ran.frontMatterRan).toBeUndefined();
    });
  }

  it('still reads YAML after a bare line, with a BOM, CRLF or trailing blanks', () => {
    for (const text of ['---\na: 1\n---\nbody\n', '\uFEFF---\na: 1\n---\nbody\n', '---  \r\na: 1\r\n---\r\nbody\n']) expect(matter(text, {})).toMatchObject({ data: { a: 1 }, content: 'body\n' });
  });

  it('cuts the block where gray-matter does', () => {
    for (const text of ['---\na: 1\n---\n\nbody\n', '---\na: 1\n--- \nbody', '---\na: 1\n---more\n', '---\na: 1\n', '---', '---\n---\nbody', '---\n# only a comment\n\n---\n---\nb: 2\n---\n', '---\ntext\n---\n', '---\r\na: |\r\n  x\r\n\r\n  y\r\n---\r\n\r\nbody', '---\n\u00a0\n---\n']) {
      const { data, content } = grayMatter(text, {});
      const parsed = matter(text, {});
      expect([parsed.data, parsed.content], JSON.stringify(text)).toEqual([data, content]);
    }
  });

  it('reads long runs of blank lines at once', () => {
    for (const blank of ['\n', '\r', '\r\n', ' \n']) {
      const text = `---\n${blank.repeat(40_000)}a: 1\n---\nbody\n`;
      const start = performance.now();
      expect(matter(text, {})).toMatchObject({ data: { a: 1 }, content: 'body\n' });
      expect(performance.now() - start, `ms for lines ending with ${JSON.stringify(blank)}`).toBeLessThan(250);
    }
  });

  it('reads times as before, and a very long run of them as text', () => {
    expect(matter('---\na: 1:30:00\nb: -1:30.5\nc: 08:15\n---\n', {}).data).toEqual({ a: 5400, b: -90.5, c: '08:15' });
    const long = `1${':30'.repeat(150_000)}`;
    for (const value of [long, `-${long}`, `${long}.5`]) {
      const start = performance.now();
      expect(matter(`---\na: ${value}\n---\n`, {}).data).toEqual({ a: value });
      expect(matter(matter.stringify('', { a: value }), {}).data).toEqual({ a: value });
      expect(performance.now() - start, 'ms').toBeLessThan(250);
    }
    for (const tag of ['!!int', '!!float']) {
      const start = performance.now();
      expect(() => matter(`---\na: ${tag} "1${'\\x3a30'.repeat(100_000)}"\n---\n`, {})).toThrow(/cannot resolve/);
      expect(performance.now() - start, 'ms').toBeLessThan(250);
    }
  });

  it('keeps no text, and gives a refused block the same answer every time', () => {
    (grayMatter as unknown as { clearCache(): void }).clearCache();
    const bad = '---\ntitle: Fix: login\n---\n# Broken\n';
    for (let i = 0; i < 2; i++) {
      expect(matter('---\na: 1\n---\nbody\n').data).toEqual({ a: 1 });
      expect(matter(bad)).toEqual({ data: {}, content: bad });
      expect(() => matter(bad, {})).toThrow();
    }
    expect((grayMatter as unknown as { cache: object }).cache).toEqual({});
  });

  it('is the only module that imports gray-matter', () => {
    const files = execFileSync('git', ['grep', '-lE', `(from|import|require)[ (]*['"]gray-matter`, '--', '*.ts', '*.tsx', '*.mjs', '*.js', ':!*.test.ts'], { encoding: 'utf8' });
    expect(files.trim()).toBe('shared/frontMatter.ts');
  });
});
