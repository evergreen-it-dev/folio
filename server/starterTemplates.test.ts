import { describe, expect, it } from 'vitest';
import { uiLanguageSchema } from '../shared/contracts.js';
import { serverText, serverTextLanguages } from './serverText.js';
import { starterTemplates } from './starterTemplates.js';

describe('starter template languages', () => {
  it.each(serverTextLanguages())('uses the %s server bundle without changing file names', language => {
    const templates = starterTemplates(uiLanguageSchema.parse(language));
    expect(templates.map(template => template.stem)).toEqual(['meeting-notes', 'how-to', 'decision-record']);
    for (const template of templates) {
      expect(template.markdown).toBe(serverText(`starterTemplate.${template.stem}` as Parameters<typeof serverText>[0], language));
      expect(template.description).toBe(serverText(`starterTemplate.${template.stem}.description` as Parameters<typeof serverText>[0], language));
    }
  });
});
