/**
 * The Cyrillic case of plainExcerptWikilinks.test.ts: a wikilink whose page name is
 * not ASCII is flattened like any other. Pure: no database.
 */
import { describe, expect, it } from 'vitest';
import { plainExcerpt } from './card.js';

describe('plainExcerpt: wikilinks with Cyrillic page names', () => {
  it('cyrillic', () => {
    expect(plainExcerpt('див. [[Привіт]] і [[Привіт|привіт]]', 'Title', 5000)).toBe('див. Привіт і привіт');
  });
});
