import { describe, expect, it } from 'vitest';
import { UI_LANGUAGES, toUiLanguage } from './languages';
import { pickInitialLanguage } from './index';
import { bundlesFrom } from './bundles';

const bundles = bundlesFrom(import.meta.glob('../app/i18n/*.json', { eager: true, import: 'default' }));

describe('interface languages', () => {
  it('come from the shipped bundles and retain the existing preferred order', () => {
    expect([...UI_LANGUAGES].sort()).toEqual(Object.keys(bundles).sort());
    expect(UI_LANGUAGES.slice(0, 2)).toEqual(['uk', 'en']);
  });
});

describe('toUiLanguage', () => {
  it.each(UI_LANGUAGES)('accepts %s with or without a region, in any case', (language) => {
    expect(toUiLanguage(language)).toBe(language);
    expect(toUiLanguage(`${language.toUpperCase()}-XX`)).toBe(language);
  });

  it('maps Russian to Ukrainian', () => {
    expect(toUiLanguage('ru')).toBe('uk');
    expect(toUiLanguage('ru-RU')).toBe('uk');
  });

  it('rejects everything else', () => {
    expect(toUiLanguage('de-DE')).toBeNull();
    expect(toUiLanguage('')).toBeNull();
    expect(toUiLanguage(null)).toBeNull();
    expect(toUiLanguage(undefined)).toBeNull();
  });
});

describe('pickInitialLanguage', () => {
  it.each(UI_LANGUAGES)('retains an explicit %s choice and detects its browser tag', (language) => {
    expect(pickInitialLanguage(language, [])).toBe(language);
    expect(pickInitialLanguage(null, [`${language}-XX`])).toBe(language);
  });

  it('prefers the saved choice, and a saved ru becomes uk', () => {
    expect(pickInitialLanguage('en', ['uk'])).toBe('en');
    expect(pickInitialLanguage('ru', ['en'])).toBe('uk');
  });

  it('reads the browser languages in order; a Russian browser gets Ukrainian', () => {
    expect(pickInitialLanguage(null, ['ru-RU', 'en-US'])).toBe('uk');
    expect(pickInitialLanguage(null, ['de-DE', 'en-US', 'uk'])).toBe('en');
    expect(pickInitialLanguage('xx', ['uk-UA'])).toBe('uk');
  });

  it('falls back to English when nothing matches', () => {
    expect(pickInitialLanguage(null, ['de-DE', 'it'])).toBe('en');
    expect(pickInitialLanguage(null, [])).toBe('en');
  });
});
