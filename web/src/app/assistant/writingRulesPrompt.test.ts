import { describe, expect, it } from 'vitest';
import { writingRulesCheckMessage, writingRulesFixMessage, writingRulesLanguageName } from './writingRulesPrompt';

describe('writing rules response language', () => {
  it('keeps instructions in English while asking for Korean feedback', () => {
    const language = writingRulesLanguageName('ko-KR');
    expect(language).toBe('Korean');
    const target = { pageId: 'example-page', title: 'Example page', uiLanguage: language };
    expect(writingRulesCheckMessage(target)).toContain('in Korean, whatever language these instructions are in');
    expect(writingRulesFixMessage(target)).toContain('in Korean');
  });

  it('asks for Japanese feedback for Japanese interface tags', () => {
    expect(writingRulesLanguageName('ja')).toBe('Japanese');
    expect(writingRulesLanguageName('ja-JP')).toBe('Japanese');
    const target = { pageId: 'example-page', title: 'Example page', uiLanguage: 'Japanese' as const };
    expect(writingRulesCheckMessage(target)).toContain('in Japanese, whatever language these instructions are in');
  });

  it('asks for Spanish and Portuguese feedback for their interface tags', () => {
    expect(writingRulesLanguageName('es')).toBe('Spanish');
    expect(writingRulesLanguageName('es-MX')).toBe('Spanish');
    expect(writingRulesLanguageName('pt')).toBe('Portuguese');
    expect(writingRulesLanguageName('pt-BR')).toBe('Portuguese');
    const target = { pageId: 'example-page', title: 'Example page', uiLanguage: 'Spanish' as const };
    expect(writingRulesCheckMessage(target)).toContain('in Spanish, whatever language these instructions are in');
  });

  it('asks for German feedback for German interface tags', () => {
    expect(writingRulesLanguageName('de')).toBe('German');
    expect(writingRulesLanguageName('de-AT')).toBe('German');
  });

  it('asks for French feedback for French interface tags', () => {
    expect(writingRulesLanguageName('fr')).toBe('French');
    expect(writingRulesLanguageName('fr-FR')).toBe('French');
  });

  it('retains existing language names and the English fallback', () => {
    expect(writingRulesLanguageName('uk-UA')).toBe('Ukrainian');
    expect(writingRulesLanguageName('en')).toBe('English');
    expect(writingRulesLanguageName(undefined)).toBe('English');
  });
});
