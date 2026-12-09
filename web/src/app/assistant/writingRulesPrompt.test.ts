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

  it('retains existing language names and the English fallback', () => {
    expect(writingRulesLanguageName('uk-UA')).toBe('Ukrainian');
    expect(writingRulesLanguageName('en')).toBe('English');
    expect(writingRulesLanguageName(undefined)).toBe('English');
  });
});
