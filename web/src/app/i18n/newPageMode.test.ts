import { describe, expect, it } from 'vitest';
import de from './de.json';
import en from './en.json';
import es from './es.json';
import fr from './fr.json';
import ja from './ja.json';
import ko from './ko.json';
import pt from './pt.json';
import uk from './uk.json';

const locales = { en, uk, es, fr, ja, ko, pt, de } as Record<string, any>;
const BLOCK_KEYS = ['title', 'intro', 'instance', 'reading', 'live', 'source', 'note', 'save', 'saving', 'saveFailed'];

describe.each(Object.entries(locales))('"Default mode for new pages" strings in %s', (_lang, json) => {
  it('has every key of the dialog, the menu item and the audit label', () => {
    for (const key of BLOCK_KEYS) expect(typeof json.newPageMode[key], key).toBe('string');
    expect(json.newPageMode.instance).toContain('{{mode}}');
    expect(typeof json.sidebar.spaceMenu.newPageMode).toBe('string');
    expect(typeof findAuditLabel(json)).toBe('string');
  });
});

/** The audit labels live under one object whose key list includes `space_asset_mode`. */
function findAuditLabel(node: any): unknown {
  if (node && typeof node === 'object') {
    if ('space_asset_mode' in node) return node.space_new_page_mode;
    for (const value of Object.values(node)) {
      const found = findAuditLabel(value);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}
