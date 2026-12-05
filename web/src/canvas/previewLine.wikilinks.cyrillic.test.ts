/**
 * The Cyrillic case of previewLine.wikilinks.test.ts: a wikilink whose page name is
 * not ASCII is flattened like any other. Pure: no database.
 */
import { describe, expect, it } from 'vitest';
import { previewLine } from './renderModel';

describe('previewLine: wikilinks with Cyrillic page names', () => {
  it('cyrillic', () => {
    expect(previewLine('див. [[Привіт]] і [[Привіт|привіт]]')).toBe('див. Привіт і привіт');
  });
});
