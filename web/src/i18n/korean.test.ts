import { describe, expect, it } from 'vitest';
import { uiLanguageSchema } from '@shared/contracts';
import { UI_LANGUAGES } from './languages';

const modules = import.meta.glob([
  '../*/i18n/*.json',
  '../../../server/i18n/*.json',
], { eager: true, import: 'default' });

function strings(value: unknown, prefix = ''): Record<string, string> {
  if (typeof value === 'string') return { [prefix]: value };
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) =>
    Object.entries(strings(item, prefix ? `${prefix}.${key}` : key)),
  ));
}

const groups = new Map<string, Record<string, Record<string, string>>>();
for (const [file, value] of Object.entries(modules)) {
  const slash = file.lastIndexOf('/');
  const folder = file.slice(0, slash);
  const language = file.slice(slash + 1, -'.json'.length);
  const group = groups.get(folder) ?? {};
  group[language] = strings(value);
  groups.set(folder, group);
}

const placeholders = (text: string) =>
  [...text.matchAll(/\{\{?\s*([\w.-]+)\s*\}?\}/g)].map(match => match[1]).sort();

describe.each([['ko', 'Korean'], ['ja', 'Japanese']])('%s (%s) translation bundles', (code, name) => {
  it('accepts every shipped language in the shared API contract', () => {
    for (const language of UI_LANGUAGES) expect(uiLanguageSchema.parse(language)).toBe(language);
  });

  for (const [folder, bundles] of groups) {
    it(`${folder}: provides ${name} with exactly the English keys and placeholders`, () => {
      expect(Object.keys(bundles).sort()).toEqual([...UI_LANGUAGES].sort());
      expect(bundles.en).toBeDefined();
      const korean = bundles[code];
      expect(Object.keys(korean).sort()).toEqual(Object.keys(bundles.en).sort());
      for (const [key, reference] of Object.entries(bundles.en)) {
        expect(korean[key].trim(), key).not.toBe('');
        expect(placeholders(korean[key]), key).toEqual(placeholders(reference));
      }
    });
  }
});
