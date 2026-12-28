/**
 * Headings and llms.txt descriptions are read on the event loop: taking their markup off must not take time that grows
 * with the square of the line.
 */
import { describe, expect, it } from 'vitest';
import { headingPlainText } from './export/markdown.js';
import { stripPaired } from './inlineStrip.js';
import { cutAtSentence, plainInline } from './llmsDescription.js';

const UNITS = ['[', '![', '[](', '[a](', '[a][', '[^', '<', '<a', '</a', '<http://', ' ', '# ', ' #', '.', '...', '`', '_a', '*', '%%', '[[', '![[', '$', '.")'];

describe('taking inline markup off a long line', () => {
  it.each(UNITS)('takes linear time on a long run of %j', (unit) => {
    for (const end of ['', 'x', ' #x']) {
      const line = `a${unit.repeat(Math.ceil(100_000 / unit.length))}${end}`;
      const start = performance.now();
      headingPlainText(line);
      cutAtSentence(plainInline(line));
      cutAtSentence(line);
      expect(performance.now() - start).toBeLessThan(500);
    }
  }, 120_000);

  it('still reads ordinary markup', () => {
    expect(headingPlainText('A [link](x.md) and ![pic](y.png) `code` **bold** <br> ##  ')).toBe('A link and pic code bold');
    expect(plainInline('See [docs](d.md), [ref][1][^2], <https://a.b> and <b>this</b>.')).toBe('See docs, ref, https://a.b and this.');
  });
});

describe('stripPaired', () => {
  it('takes out exactly what the pattern in its comment did', () => {
    const pattern = /<\s*(script|base|a-b)\b[\s\S]*?<\s*\/\s*\1\s*>/gi;
    const pieces = ['<script', '< SCRIPT', '</script>', '< / Script >', '<base', '</base>', '<a-b>', '</a-b>', '<', '>', '/', ' ', '\n', 'x', 'script'];
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    for (let i = 0; i < 50_000; i++) {
      const s = Array.from({ length: next(14) }, () => pieces[next(pieces.length)]).join('');
      expect(stripPaired(s, 'script|base|a-b')).toBe(s.replace(pattern, ''));
    }
  });
});
