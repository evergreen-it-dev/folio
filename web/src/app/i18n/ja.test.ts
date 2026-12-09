import { describe, expect, it } from 'vitest';
import { languageName } from '../../i18n/languages';
import japanese from './ja.json';

describe('Japanese interface labels', () => {
  it('uses the Japanese endonym in the language picker', () => {
    expect(japanese._language).toBe('日本語');
    expect(languageName('ja')).toBe('日本語');
  });
});
