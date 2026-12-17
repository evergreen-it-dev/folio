import { describe, expect, it } from 'vitest';
import { resolveInstanceNewPageMode } from './newPageMode.js';

describe('FOLIO_NEW_PAGE_MODE', () => {
  it('is reading when unset or empty, without a warning', () => {
    const warnings: string[] = [];
    expect(resolveInstanceNewPageMode(undefined, (m) => warnings.push(m))).toBe('reading');
    expect(resolveInstanceNewPageMode('', (m) => warnings.push(m))).toBe('reading');
    expect(resolveInstanceNewPageMode('  ', (m) => warnings.push(m))).toBe('reading');
    expect(warnings).toEqual([]);
  });

  it('accepts the three modes, in any case and with spaces around', () => {
    expect(resolveInstanceNewPageMode('reading')).toBe('reading');
    expect(resolveInstanceNewPageMode('live')).toBe('live');
    expect(resolveInstanceNewPageMode(' Source ')).toBe('source');
  });

  it('warns about anything else and uses reading', () => {
    const warnings: string[] = [];
    expect(resolveInstanceNewPageMode('wysiwyg', (m) => warnings.push(m))).toBe('reading');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('FOLIO_NEW_PAGE_MODE');
    expect(warnings[0]).toContain('wysiwyg');
  });
});
