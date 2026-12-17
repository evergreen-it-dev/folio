/**
 * The Cyrillic case of canvasToBoard.wikilinks.test.ts: a wikilink whose page name is
 * not ASCII is flattened like any other. Pure: no database.
 */
import { describe, expect, it } from 'vitest';
import { flattenCardMarkdown } from './canvasToBoard.js';

describe('flattenCardMarkdown: wikilinks with Cyrillic page names', () => {
  it('cyrillic', () => {
    expect(flattenCardMarkdown('див. [[Привіт]] і [[Привіт|привіт]]')).toBe('див. Привіт і привіт');
  });
});
