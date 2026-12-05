import { describe, expect, it } from 'vitest';
import { mergeCellText } from './cell-merge';

const at = (n: number) => ({ from: n, to: n });

describe('merging a remote change into an open cell', () => {
  it('a word added before the caret moves the caret along', () => {
    expect(mergeCellText('hello', 'hello', 'oh hello', at(5))).toEqual({ value: 'oh hello', from: 8, to: 8 });
  });

  it('a change after the caret leaves it where it is', () => {
    expect(mergeCellText('hello', 'hello', 'hello world', at(2))).toEqual({ value: 'hello world', from: 2, to: 2 });
  });

  it('keeps blanks the document trims away (a trailing space typed a moment ago)', () => {
    expect(mergeCellText('hello ', 'hello', 'hello!', at(6))).toEqual({ value: 'hello! ', from: 7, to: 7 });
  });

  it('a caret inside the replaced run goes after the new text', () => {
    expect(mergeCellText('a cat sat', 'a cat sat', 'a dog sat', at(4))).toEqual({ value: 'a dog sat', from: 5, to: 5 });
  });

  it('an undo that removes what was typed', () => {
    expect(mergeCellText('abc', 'abc', '', { from: 3, to: 3 })).toEqual({ value: '', from: 0, to: 0 });
  });

  it('maps a selection range', () => {
    expect(mergeCellText('one two', 'one two', 'zero one two', { from: 4, to: 7 })).toEqual({ value: 'zero one two', from: 9, to: 12 });
  });

  it('takes the remote text whole when the field no longer holds what the document had', () => {
    expect(mergeCellText('xyz', 'abc', 'abd', at(3)).value).toBe('abd');
  });

  it('never cuts a surrogate pair', () => {
    const merged = mergeCellText('a\u{1F600}', 'a\u{1F600}', 'a\u{1F601}', at(3));
    expect(merged.value).toBe('a\u{1F601}');
  });

  it('keeps a local insertion before a remote one (a composition at the start, a word added at the end)', () => {
    expect(mergeCellText('\u306Bb1', 'b1', 'b1Z', at(1))).toEqual({ value: '\u306Bb1Z', from: 1, to: 1 });
  });

  it('keeps a local insertion after a remote one', () => {
    expect(mergeCellText('b1\u306B', 'b1', 'Zb1', at(3))).toEqual({ value: 'Zb1\u306B', from: 4, to: 4 });
  });
});
