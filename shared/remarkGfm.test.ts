import type { Nodes } from 'mdast';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { describe, expect, it } from 'vitest';
import remarkGfm from './remarkGfm.js';

const processor = unified().use(remarkParse).use(remarkGfm);
const linksOf = (text: string): string[] => {
  const walk = (node: Nodes): string[] => [...(node.type === 'link' ? [node.url] : []), ...('children' in node ? node.children.flatMap(walk) : [])];
  return walk(processor.parse(text));
};

describe('remarkGfm', () => {
  it.each([
    ['dots', '.', ''],
    ['brackets and marks', '!)', ''],
    ['character references', '&lt;', ''],
    ['dots in the host name', '.', 'https://a'],
  ])('parses a URL with a long run of %s at once, without automatic links', (_name, mark, url) => {
    const started = performance.now();
    expect(linksOf(`${url || 'https://example.com/'}${mark.repeat(20_000 / mark.length)}x\n\n[a](https://example.com/a) <https://example.com/b> www.example.com`)).toEqual(['https://example.com/a', 'https://example.com/b']);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('links addresses in every other text, before and after such a one', () => {
    const text = `https://example.com/a... www.example.com, ann@example.com ${'.'.repeat(500)}`;
    const links = ['https://example.com/a', 'http://www.example.com', 'mailto:ann@example.com'];
    expect(linksOf(text)).toEqual(links);
    linksOf(`https://example.com/${'.'.repeat(500)}x`);
    expect(linksOf(text)).toEqual(links);
  });
});
