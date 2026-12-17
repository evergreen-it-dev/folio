// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { inlineSource } from './cell-field';

function source(html: string): string {
  const host = document.createElement('div');
  host.innerHTML = html;
  return inlineSource(host);
}

describe('cell read-back keeps markers flush', () => {
  it('moves a space at the edge of a styled element outside its markers', () => {
    expect(source('<strong>word </strong>next')).toBe('**word** next');
    expect(source('a<em> word</em>')).toBe('a *word*');
    expect(source('<del>x </del>y')).toBe('~~x~~ y');
    expect(source('<code>x </code>y')).toBe('`x` y');
    expect(source('<strong>word</strong>')).toBe('**word**');
  });
});
