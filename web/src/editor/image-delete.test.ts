import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { imageDeleteEdit } from './widgets';

const run = (text: string, line: number) => {
  const doc = EditorState.create({ doc: text }).doc;
  const edit = imageDeleteEdit(doc, doc.line(line).from);
  return text.slice(0, edit.from) + text.slice(edit.to);
};

describe('deleting an image from its editor', () => {
  it('takes the line and closes the gap to one blank line', () => {
    expect(run('Above\n\n![a](x.png)\n\nBelow', 3)).toBe('Above\n\nBelow');
  });
  it('takes only the line when text touches it', () => {
    expect(run('Above\n![a](x.png)\nBelow', 2)).toBe('Above\nBelow');
  });
  it('handles the first and the last line', () => {
    expect(run('![a](x.png)\n\nBelow', 1)).toBe('\nBelow');
    expect(run('Above\n\n![a](x.png)', 3)).toBe('Above\n');
    expect(run('![a](x.png)', 1)).toBe('');
  });
  it('keeps a callout together', () => {
    expect(run('> [!note]\n> ![a](x.png)\n> more', 2)).toBe('> [!note]\n> more');
  });
});
