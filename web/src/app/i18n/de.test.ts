import { describe, expect, it } from 'vitest';
import { languageName } from '../../i18n/languages';
import english from './en.json';
import german from './de.json';

function strings(value: unknown, path = ''): [string, string][] {
  if (typeof value === 'string') return [[path, value]];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => strings(item, path ? `${path}.${key}` : key));
}

describe('German interface labels', () => {
  it('uses the language\'s own name in the language picker', () => {
    expect(german._language).toBe('Deutsch');
    expect(languageName('de')).toBe('Deutsch');
  });

  it('never says "Abbrechen" (cancel) for revoking, so a dialog cannot show two equal buttons', () => {
    const texts = new Map(strings(german));
    const revoke = strings(english).filter(([, text]) => /^(— )?revoke\b/i.test(text));
    expect(revoke.length).toBeGreaterThan(0);
    for (const [path] of revoke) {
      expect(texts.get(path), path).toMatch(/widerruf|entziehen/i);
      expect(texts.get(path), path).not.toMatch(/abbrechen/i);
    }
  });
});
