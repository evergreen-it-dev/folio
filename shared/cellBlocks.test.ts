import { describe, expect, it } from 'vitest';
import { flattenCellBlocks, parseCellBlockLine, serializeCellBlock } from './cellBlocks';
import { stripStatusDirectives } from './status';
import { phrasingToPlainText } from './inlineText';

describe('cell block directives', () => {
  it('serializes and parses every kind', () => {
    for (const kind of ['h1', 'h2', 'h3', 'quote'] as const) {
      expect(serializeCellBlock(kind, 'Plan')).toBe(`:${kind}[Plan]`);
      expect(parseCellBlockLine(`:${kind}[Plan]`)).toEqual({ kind, text: 'Plan' });
    }
  });

  it('round-trips brackets: balanced stay, unbalanced are escaped', () => {
    expect(serializeCellBlock('h1', 'a [b](c) d')).toBe(':h1[a [b](c) d]');
    const lone = serializeCellBlock('h2', 'a ] b');
    expect(lone).toBe(':h2[a \\] b]');
    expect(parseCellBlockLine(lone)).toEqual({ kind: 'h2', text: 'a ] b' });
    expect(parseCellBlockLine(serializeCellBlock('quote', '[x'))?.text).toBe('[x');
  });

  it('only a whole line counts', () => {
    expect(parseCellBlockLine(':h1[a] tail')).toBeNull();
    expect(parseCellBlockLine('lead :h1[a]')).toBeNull();
    expect(parseCellBlockLine(':h4[a]')).toBeNull();
    expect(parseCellBlockLine(':h1[]')).toBeNull();
  });

  it('flattens to the bare text (portable fallback)', () => {
    expect(flattenCellBlocks('| :h1[Plan]<br>:quote[said \\] so]<br>x |')).toBe('| Plan<br>said ] so<br>x |');
    expect(stripStatusDirectives(':h2[A] :status[B]')).toBe('A B');
    expect(flattenCellBlocks('no directives here')).toBe('no directives here');
    expect(flattenCellBlocks(':h1[open :h2[a [b] \\[c] ]\n:h1[open :h3[d]')).toBe('open :h2[a [b] [c] \n:h1[open d');
    expect(flattenCellBlocks(':h1[a\nb]')).toBe(':h1[a\nb]');
  });

  it('is flattened in plain text of inline markdown', () => {
    expect(phrasingToPlainText([{ type: 'text', value: ':h3[Title]' }])).toBe('Title');
  });
});
