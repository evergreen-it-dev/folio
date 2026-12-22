import { describe, expect, it } from 'vitest';
import { parseMarkdownAst, parseMarkdownAstAsync } from './markdownAst.js';

describe('a text that is costly to parse', () => {
  it('is parsed once: whoever parses it again gets the same tree at once', async () => {
    const emphasis = '*a_ '.repeat(3_000);
    const table = `# Report\n\n  | A | B | C |\n  |---|---|---|\n${'  | cell | cell | cell |\n'.repeat(2_000)}`;
    for (const text of [`# Report\n\n${emphasis}\n`, table]) {
      const timed = async () => {
        const started = performance.now();
        const tree = await parseMarkdownAstAsync(text);
        return { tree, ms: performance.now() - started };
      };
      const first = await timed();
      const expected = JSON.stringify(first.tree);
      // Each caller gets a tree of its own.
      first.tree.children.length = 0;
      const second = await timed();
      expect(JSON.stringify(second.tree)).toBe(expected);
      expect(second.ms).toBeLessThan(first.ms / 3);
    }
  });

  it('keeps its place in a page that is parsed in pieces', async () => {
    const block = `  | A | B | C |\n  |---|---|---|\n${'  | cell | cell | cell |\n'.repeat(2_000)}`;
    const headingLines = async (before: string) => (await parseMarkdownAstAsync(`${before}${block}\n# End\n`)).children.flatMap((c) => (c.type === 'heading' ? [c.position!.start.line] : []));
    expect(await headingLines('')).toEqual([2_004]);
    expect(await headingLines('Text.\n\n')).toEqual([2_006]);
    expect(await headingLines(`${'Text.\n\n'.repeat(3_000)}`)).toEqual([8_004]);
  });

  it('fails again when it could not be parsed', async () => {
    const deep = '>'.repeat(9_000);
    await expect(parseMarkdownAstAsync(deep)).rejects.toThrow(RangeError);
    const started = performance.now();
    await expect(parseMarkdownAstAsync(deep)).rejects.toThrow(RangeError);
    expect(performance.now() - started).toBeLessThan(50);
    expect(() => parseMarkdownAst('Text.')).not.toThrow();
  });
});
