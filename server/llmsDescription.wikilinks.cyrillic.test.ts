/**
 * The Cyrillic case of llmsDescription.wikilinks.test.ts: a wikilink whose page name is
 * not ASCII is flattened like any other. Pure: no database.
 */
import { describe, expect, it } from 'vitest';
import { plainInline } from './llmsDescription.js';

describe('plainInline: wikilinks with Cyrillic page names', () => {
  it('cyrillic', () => {
    expect(plainInline('див. [[Привіт]] і [[Привіт|привіт]]')).toBe('див. Привіт і привіт');
  });
});
