import { describe, expect, it } from 'vitest';
import { BaseBudgetError } from '../../shared/bases/evaluate.js';
import { runWithRegexLimit, usesRegex } from './regexLimit.js';

describe('the time limit of a base with a regular expression', () => {
  const config = (expr: string) => ({ formulas: { f: expr }, properties: {}, summaries: {}, views: [] });
  const long = 'a'.repeat(2000);

  it('finds a regex literal anywhere in the config, and only a real one', () => {
    for (const expr of ['/a+/.matches(file.name)', 'title.replace(/x/g, "-")', '[1].map(value + title.split(/,/).length)']) expect(usesRegex(config(expr)), expr).toBe(true);
    expect(usesRegex({ filters: { and: ['file.hasTag("x")', { not: ['/y/.matches(title)'] }] } })).toBe(true);
    for (const expr of ['price / 2', 'file.inFolder("a/b")', 'not an expression /', '']) expect(usesRegex(config(expr)), expr).toBe(false);
  });

  it('visits a config full of YAML aliases, or a cycle, once', () => {
    let level: unknown = ['a/b'];
    for (let i = 0; i < 40; i++) level = [level, level];
    const cycle: Record<string, unknown> = { a: 'b/c' };
    cycle.self = cycle;
    expect(usesRegex(level)).toBe(false);
    expect(usesRegex(cycle)).toBe(false);
  });

  it('terminates a match that backtracks, in every use of a pattern', () => {
    const cfg = config('/(a|a)*b/.matches(title)');
    for (const run of [() => /(a|a)*b/.test(long), () => long.replace(/a*a*a*a*a*a*c/g, '-'), () => long.split(/(?=a*a*a*a*b)a/)]) {
      const started = Date.now();
      expect(() => runWithRegexLimit<unknown>(cfg, run, 200)).toThrow(BaseBudgetError);
      expect(Date.now() - started).toBeLessThan(3000);
    }
    // The next query is not affected.
    expect(runWithRegexLimit(cfg, () => 'Alpha 1'.replace(/(\d)/, '[$1]'), 200)).toBe('Alpha [1]');
  });

  it('passes the errors of the evaluation through', () => {
    expect(() => runWithRegexLimit(config('/a/.matches(title)'), () => { throw new BaseBudgetError(); })).toThrow(BaseBudgetError);
  });
});
