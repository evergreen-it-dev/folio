/**
 * The Cyrillic cases of wikilinkRewrite.test.ts: page and file names that are not ASCII.
 * Pure: no database.
 */
import { describe, expect, it } from 'vitest';
import { rewriteLinks } from './markdown.js';
import { buildPagePathIndex } from '../wikilinks.js';

const base = {
  baseUrl: 'https://folio.example.com',
  space: 'eng',
  dirPath: 'guides',
  idByPath: new Map<string, string>([['guides/Привіт.md', 'p2']]),
  included: new Map(),
  ownAnchors: new Map<string, string>(),
  pagePaths: buildPagePathIndex(['guides/Привіт.md']),
  pageUrl: (id: string, frag: string) => `https://folio.example.com/p/${id}${frag}`,
};

describe('rewriteLinks: Cyrillic names', () => {
  it('cyrillic', () => {
    expect(rewriteLinks('[[Привіт]] і [[Привіт|привіт]]', { ...base, wikilinks: true })).toBe(
      '[Привіт](https://folio.example.com/p/p2) і [привіт](https://folio.example.com/p/p2)',
    );
  });

  it('cyrillic and emoji', () => {
    expect(rewriteLinks('![[фото 🚀.png|кіт]]', base)).toBe('![кіт](<https://folio.example.com/files/eng/guides/фото 🚀.png>)');
  });
});
