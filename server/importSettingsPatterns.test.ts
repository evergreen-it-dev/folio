/**
 * Text that a person with a space of their own sends must cost about what its size suggests. Each input here took
 * seconds to minutes, or never ended; `vm` stops a call that is still running after a second.
 */
import * as vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { sanitizeSiteCss } from '../shared/siteCss.js';
import { inferColumns } from '../shared/tables/csv.js';
import { wrapSvg } from './artifact/import.js';
import { htmlTitle, htmlVisibleText } from './artifact/manifest.js';
import { sanitizeExportCss } from './export/css.js';
import { compileScanIgnore } from './scanIgnore.js';
import { inlineAssetImages, inlineAssetUrlsInCss } from './spaceAppearance.js';

const fill = (unit: string, chars: number) => unit.repeat(Math.floor(chars / unit.length));
const siteCss = (css: string) => sanitizeSiteCss(css, { assetUrl: (name) => `/assets/${name}` }).css;
const inOneSecond = <T>(run: () => T): T => vm.runInNewContext('run()', { run }, { timeout: 1000 }) as T;
const CSS = 250_000; // just below the limit of a stylesheet
const HTML = 2_000_000; // htmlVisibleText reads 2,048,000 characters

describe('text that costs far more than its size', () => {
  it.each<[string, () => unknown]>([
    ['column ids: two equal headers of 40 characters', () => inferColumns([[fill('a', 40), fill('a', 40)]])],
    ['column ids: a run of underscores', () => inferColumns([[`a${fill('_', 1_000_000)}a`]])],
    ['column ids: a run of combining marks', () => inferColumns([[`a${fill('\u0301\u0327', 100_000)}`]])], // this call cannot be stopped: 2 s without a limit
    ['ignore pattern: many wildcards', () => compileScanIgnore([`${'*a'.repeat(50)}*b`])('a'.repeat(255), true)],
    ['site.css: blanks in a nested url()', () => siteCss(`a{b:image-set(url(${fill(' ', CSS)}"x" y))}`)],
    ['site.css: url( in url( in an image-set()', () => siteCss(`a{b:image-set(${'url('.repeat(CSS / 5)}"x"${')'.repeat(CSS / 5)})}`)],
    ['site.css: url( in a nested string', () => siteCss(`a{b:image-set(f("${fill('url(', CSS)}"))}`)],
    ['export.css: blanks in a url()', () => sanitizeExportCss(`a{b:url(${fill(' ', CSS)}'}`)],
    ['export.css: url( in url(', () => sanitizeExportCss(fill('url(', CSS))],
    ['export.css: strings in url( without an end', () => sanitizeExportCss(fill(`url("url('`, CSS))],
    ['export.css: escapes in a url()', () => sanitizeExportCss(fill('url(\\"', CSS))],
    ['export.css: one long string', () => sanitizeExportCss(`a{b:url("${fill('x', CSS)}`)],
    ['export.css: comments without an end', () => sanitizeExportCss(fill('/* ', CSS))],
    ['export.css: @import without an end', () => sanitizeExportCss(fill('@import ', CSS))],
    ['print stylesheet: url( in url(', () => inlineAssetUrlsInCss('none', fill('url(', CSS))],
    ['PDF template: <img without an end', () => inlineAssetImages('none', fill('<img ', 500_000))],
    ['artifact: comments without an end', () => htmlVisibleText(fill('<!--', HTML))],
    ['artifact: drawings without an end', () => htmlVisibleText(fill('<svg ', HTML))],
    ['artifact: drawings without an end after one with', () => htmlVisibleText(`<svg></svg>${fill('<svg>', HTML)}`)],
    ['artifact: < without >', () => htmlVisibleText(fill('<', HTML))],
    ['artifact: < without > before a paragraph', () => htmlVisibleText(`${fill('<', HTML)}<p>`)],
    ['artifact: <p without >', () => htmlVisibleText(fill('<p ', HTML))],
    ['artifact: an XML declaration without an end', () => wrapSvg(fill('<?xml', HTML), 'x')],
    ['artifact: a DOCTYPE without an end', () => wrapSvg(fill('<!DOCTYPE', HTML), 'x')],
    // At most 64 KB are read for a title: 100 of them show the difference.
    ['artifact: titles without an end', () => { for (let i = 0; i < 100; i++) htmlTitle(fill('<title ', 65_536)); }],
  ])('%s', (_name, run) => {
    inOneSecond(run);
  });
});

describe('ordinary text gives the same result', () => {
  it('column ids stay unique and within 32 characters', () => {
    const header = ['Number of employees at the end of the first quarter', 'Number of employees at the end of the second quarter', 'Name', 'Name'];
    const ids = [...inOneSecond(() => inferColumns([header]))].map((c) => c.id);
    expect(ids).toEqual(['number_of_employees_at_the_end_o', 'number_of_employees_at_the_end_2', 'name', 'name_2']);
  });

  it('ignore patterns: * is any run of characters, the empty one too', () => {
    const matches = (pattern: string, name: string) => compileScanIgnore([pattern])(name, true);
    for (const [pattern, name] of [['*a*b', 'xaxab'], ['a*a', 'aa'], ['*.tmp', 'A.TMP'], ['a**b', 'ab'], ['*ab*ab', 'abxab'], ['a+(1)', 'a+(1)']]) {
      expect(matches(pattern, name), `${pattern} ${name}`).toBe(true);
    }
    for (const [pattern, name] of [['a*a', 'a'], ['*ab*ab', 'xab'], ['a*b', 'abc'], ['*.tmp', 'xtmp'], ['a', 'aa']]) {
      expect(matches(pattern, name), `${pattern} ${name}`).toBe(false);
    }
  });

  it('stylesheets: every url() is judged, also one right after another or with a bracket in quotes', () => {
    expect(siteCss('a{b:image-set(url(x.png)url(https://example.com/a) 1x)}')).toBe('a{b:image-set(url("/assets/x.png")none 1x)}');
    expect(siteCss('a{b:image-set(my-url(x.png) 1x)}')).toBe('a{b:image-set(my-url(x.png) 1x)}');
    expect(sanitizeExportCss(`a{b:url("https://example.com/a)b")}`).css).toBe('a{b:none}');
    expect(sanitizeExportCss('a{b:url( logo.png )}').css).toBe('a{b:url( logo.png )}');
    expect(sanitizeExportCss('a{b:c}@import url(https://example.com/a.css)').css).toBe('a{b:c}');
    // A line break ends a string, and a `url(` may stand in one: neither hides the address after it.
    expect(sanitizeExportCss('a{b:url("x\n);c:url(https://example.com/a);d:")"}').css).toBe('a{b:url("x\n);c:none;d:")"}');
    expect(sanitizeExportCss('a{b:"url(";c:url(https://example.com/a);d:")"}').css).toBe('a{b:"url(";c:none;d:")"}');
    expect(sanitizeExportCss('a{b:url("https:\\\n//example.com/a")}').css).toBe('a{b:none}');
    expect(siteCss(`a{b:image-set(url('data:image/svg+xml,<svg id="x">') 1x)}`)).toBe('a{b:image-set(url("data:image/svg+xml,<svg id=\\"x\\">") 1x)}');
    expect(sanitizeExportCss('a{b:url(https://example.com/a').css).toBe('a{b:none');
    expect(sanitizeExportCss('a{b:url("https://example.com/a').css).toBe('a{b:none');
    expect(sanitizeExportCss('a{b:url(//example.com/a\\")}').css).toBe('a{b:none}');
    expect(sanitizeExportCss('a{b:"url(\n;c:url(https://example.com/a)}').css).toBe('a{b:"url(\n;c:none}');
    // The rules after a string that a line break ended stay.
    expect(sanitizeExportCss('a{b:url("//example.com\n);c:d;e:")"}').css).toBe('a{b:url("//example.com\n);c:d;e:")"}');
    // A comment that is not closed may be a string: the rest of the file stays.
    expect(sanitizeExportCss('a{content:"/*"} b{c:d}').css).toBe('a{content:"/*"} b{c:d}');
  });

  it('artifact text: what is not closed stays, what is closed goes', () => {
    expect(htmlVisibleText('a <!-- b <svg>c</svg> <p>d</p> e < f')).toBe('a <!-- b d e < f');
    expect(htmlVisibleText('<svg>a</svg>b<SVG>c</svg >d<template>e <svg>f')).toBe('b d e f');
    expect(htmlTitle('<title lang="en">A <b>b</b></title >')).toBe('A b');
    expect(htmlTitle('<title>A')).toBeUndefined();
  });
});
