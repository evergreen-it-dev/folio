import { describe, expect, it } from 'vitest';
import { languageName } from '../../i18n/languages';
import spanish from './es.json';
import portuguese from './pt.json';
import french from './fr.json';

describe('Spanish and Brazilian Portuguese interface labels', () => {
  it('uses each language\'s own name in the language picker', () => {
    expect(spanish._language).toBe('Español');
    expect(languageName('es')).toBe('Español');
    expect(portuguese._language).toBe('Português (Brasil)');
    expect(languageName('pt')).toBe('Português (Brasil)');
      expect(french._language).toBe('Français');
    expect(languageName('fr')).toBe('Français');
  });
});
