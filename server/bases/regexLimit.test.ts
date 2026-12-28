import { describe, expect, it } from 'vitest';
import { BaseBudgetError } from '../../shared/bases/evaluate.js';
import { runWithTimeLimit } from './regexLimit.js';

describe('the time limit of a base query', () => {
  const long = 'a'.repeat(2000);

  it('terminates a match that backtracks, in every use of a pattern, and a plain loop', () => {
    for (const run of [() => /(a|a)*b/.test(long), () => long.replace(/a*a*a*a*a*a*c/g, '-'), () => long.split(/(?=a*a*a*a*b)a/), () => { for (;;); }]) {
      const started = Date.now();
      expect(() => runWithTimeLimit<unknown>(run, 200)).toThrow(BaseBudgetError);
      expect(Date.now() - started).toBeLessThan(3000);
    }
    // The next query is not affected.
    expect(runWithTimeLimit(() => 'Alpha 1'.replace(/(\d)/, '[$1]'), 200)).toBe('Alpha [1]');
  });

  it('passes the errors of the evaluation through', () => {
    expect(() => runWithTimeLimit(() => { throw new BaseBudgetError(); })).toThrow(BaseBudgetError);
  });
});
