import { describe, expect, it } from 'vitest';
import { languageName } from '../../i18n/languages';
import korean from './ko.json';

describe('Korean interface labels', () => {
  it('uses the Korean endonym in the language picker', () => {
    expect(korean._language).toBe('한국어');
    expect(languageName('ko')).toBe('한국어');
  });
});
