import { describe, expect, it } from 'vitest';
import { buildTurndownService } from './confluenceImport.js';

describe('confluence import: bold/italic stay flush', () => {
  it('moves spaces and line breaks at the edge outside the markers', () => {
    const td = buildTurndownService();
    expect(td.turndown('<p><strong>Review </strong>x</p>')).toBe('**Review** x');
    expect(td.turndown('<p><em>it </em>x</p>')).toBe('_it_ x');
    expect(td.turndown('<p><strong>Text<br></strong>after</p>')).toMatch(/^\*\*Text\*\*\s+after$/);
  });
});
