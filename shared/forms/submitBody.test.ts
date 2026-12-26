import { describe, expect, it } from 'vitest';
import { submitFormBodySchema } from '../contracts.js';
import { TABLE_LIMITS } from '../tables/limits.js';

const accepts = (value: unknown) => submitFormBodySchema.safeParse({ values: { a: value } }).success;

describe('submitFormBodySchema: the size of one answer', () => {
  it('takes every answer a cell can hold', () => {
    expect(accepts('x'.repeat(TABLE_LIMITS.cellChars.hard))).toBe(true);
    expect(accepts(Array.from({ length: 5_000 }, (_, i) => `user-${i}`))).toBe(true);
  });

  it('refuses an answer far above that before any check reads it', () => {
    expect(accepts('x'.repeat(100_001))).toBe(false);
    expect(accepts(['x'.repeat(100_001)])).toBe(false);
    expect(accepts(Array(10_001).fill('x'))).toBe(false);
  });
});
