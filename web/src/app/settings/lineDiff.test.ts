import { describe, expect, it } from 'vitest';
import { diffLines, exceedsDiffLimit, type DiffLine } from '@shared/lineDiff';

const textOf = (lines: DiffLine[], side: 'del' | 'add') => lines.filter((l) => l.kind === 'same' || l.kind === side).map((l) => l.text).join('\n');
const changes = (lines: DiffLine[]) => lines.filter((l) => l.kind !== 'same').map((l) => `${l.kind} ${l.text}`);

describe('line diff of long texts', () => {
  const page = Array.from({ length: 6_000 }, (_, i) => (i % 3 === 0 ? '' : `line ${i}`));

  it('finds a few changes far apart, where the LCS table would be too big', () => {
    const next = [...page];
    next[10] = 'changed near the top';
    next.splice(3_000, 2);
    next.push('one more');
    const [before, after] = [page.join('\n'), next.join('\n')];
    expect(exceedsDiffLimit(before, after)).toBe(false);
    const diff = diffLines(before, after);
    expect(changes(diff)).toEqual(['del line 10', 'add changed near the top', 'del ', 'del line 3001', 'add one more']);
    expect(textOf(diff, 'del')).toBe(before);
    expect(textOf(diff, 'add')).toBe(after);
  });

  it('rebuilds both texts from random edits', () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    for (let round = 0; round < 5; round++) {
      const next = [...page];
      for (let n = 0; n < 100; n++) next.splice(random(next.length), random(3), ...Array.from({ length: random(3) }, () => `line ${random(6_000)}`));
      const diff = diffLines(page.join('\n'), next.join('\n'));
      expect(textOf(diff, 'del')).toBe(page.join('\n'));
      expect(textOf(diff, 'add')).toBe(next.join('\n'));
      expect(changes(diff).length).toBeLessThan(400);
    }
  });

  it('gives up quickly when everything changed', () => {
    const other = page.map((_, i) => `other ${i}`);
    const started = performance.now();
    expect(exceedsDiffLimit(page.join('\n'), other.join('\n'))).toBe(true);
    expect(diffLines(page.join('\n'), other.join('\n'))).toHaveLength(12_000);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
