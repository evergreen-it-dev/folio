import { execFileSync } from 'node:child_process';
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

  it('is the only module that imports gray-matter', () => {
    const files = execFileSync('git', ['grep', '-lE', `(from|import|require)[ (]*['"]gray-matter`, '--', '*.ts', '*.tsx', '*.mjs', '*.js', ':!*.test.ts'], { encoding: 'utf8' });
    expect(files.trim()).toBe('shared/frontMatter.ts');
  });
});
