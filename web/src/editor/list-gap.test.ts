import { Text } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { isListGap } from './list-gap';

const doc = (s: string) => Text.of(s.split('\n'));

describe('isListGap', () => {
  it('is the blank line between a paragraph and a list starting at N', () => {
    expect(isListGap(doc('Intro:\n\n2. a\n3. b'), 2)).toBe(true);
    expect(isListGap(doc('> Intro:\n>\n> 2. a'), 2)).toBe(true);
  });

  it('is not any other blank line', () => {
    expect(isListGap(doc('Intro:\n\n1. a'), 2)).toBe(false);
    expect(isListGap(doc('# H\n\n2. a'), 2)).toBe(false);
    expect(isListGap(doc('Intro:\n\nmore'), 2)).toBe(false);
    expect(isListGap(doc('- x\n\n2. a'), 2)).toBe(false);
  });
});
