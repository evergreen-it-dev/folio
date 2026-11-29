import { describe, expect, it } from 'vitest';
import { renderMarkdownToHtml } from './pipeline';

const render = (md: string): string => renderMarkdownToHtml(md, { space: 's', pagePath: 'p.md' });
const table = (cell: string): string => `| A |\n| --- |\n| ${cell} |`;

describe('cell block directives in reading mode', () => {
  it('renders :hN[...] on its own cell line as a heading-styled span', () => {
    const html = render(table(':h2[Plan]<br>body'));
    expect(html).toContain('<span class="folio-cell-block folio-cell-block--h2" role="heading" aria-level="2">Plan</span>');
    expect(html).toContain('body');
    expect(html).not.toContain('<h2');
  });

  it('renders :quote[...] and keeps inline markup in the label', () => {
    const html = render(table('intro<br>:quote[said **so**]'));
    expect(html).toContain('<span class="folio-cell-block folio-cell-block--quote">said <strong>so</strong></span>');
  });

  it('reads escaped brackets back', () => {
    expect(render(table(':h1[a \\] b]'))).toContain('>a ] b</span>');
  });

  it('leaves mid-line directives and ones outside a table as their source text', () => {
    expect(render(table('see :h1[x] here'))).toContain(':h1[x]');
    expect(render(table('see :h1[x] here'))).not.toContain('folio-cell-block');
    expect(render(':h1[x]')).not.toContain('folio-cell-block');
  });

  it('does not feed the page outline', async () => {
    const { extractHeadings } = await import('./headings');
    expect(extractHeadings(table(':h1[Cell title]')).map((h) => h.text)).toEqual([]);
  });
});
