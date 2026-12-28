import { describe, expect, it } from 'vitest';
import { markdownToHtml } from './print.js';

describe('print: ++underline++', () => {
  it('renders ++text++ as <ins>, nested with bold, and keeps legacy tags and C++', async () => {
    const html = await markdownToHtml('a ++u++ **++b++** and <ins>old</ins> and C++ ok');
    expect(html).toContain('a <ins>u</ins>');
    expect(html).toContain('<strong><ins>b</ins></strong>');
    expect(html).toContain('<ins>old</ins>');
    expect(html).toContain('C++ ok');
  });
});

it('print: a long document is parsed in pieces, others are served in between', async () => {
  let turns = 0;
  const count = () => void (turns++, (next = setImmediate(count)));
  let next = setImmediate(count);
  const html = await markdownToHtml('# Part\n\nSome text.\n\n'.repeat(6_000));
  clearImmediate(next);
  expect(html.split('<h1>').length - 1).toBe(6_000);
  expect(turns).toBeGreaterThan(5);
});
