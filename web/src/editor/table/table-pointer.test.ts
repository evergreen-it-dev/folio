import { markdown } from '@codemirror/lang-markdown';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { GFM } from '@lezer/markdown';
import { describe, expect, it } from 'vitest';
import { caretOutsideTable } from './table-pointer';

const DOC = 'Intro\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nAfter\n';

function state(doc: string): EditorState {
  const s = EditorState.create({ doc, extensions: markdown({ extensions: GFM }) });
  ensureSyntaxTree(s, s.doc.length, 5000);
  return s;
}

describe('caretOutsideTable', () => {
  it('moves a caret at the table start to the line above', () => {
    const s = state(DOC);
    const start = DOC.indexOf('| a');
    expect(caretOutsideTable(s, start)).toBe(start - 1);
  });

  it('moves a caret near the table end to the line below', () => {
    const s = state(DOC);
    const end = DOC.indexOf('| 2 |') + 5;
    expect(caretOutsideTable(s, end)).toBe(end + 1);
  });

  it('leaves a caret outside tables alone', () => {
    expect(caretOutsideTable(state(DOC), 2)).toBeNull();
  });

  it('counts the folio-table line and the blank line above the table as part of it', () => {
    const doc = 'Intro\n\n[//]: # (folio-table: bg=A1:blue)\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nAfter\n';
    const s = state(doc);
    const meta = doc.indexOf('[//]');
    expect(caretOutsideTable(s, meta)).toBe(meta - 1);
    expect(caretOutsideTable(s, meta + 5)).toBe(meta - 1);
    expect(caretOutsideTable(s, doc.indexOf('| a') - 1)).toBe(meta - 1);
  });

  it('catches a caret before the `> ` of a table row in a callout', () => {
    const doc = '> [!toggle]+ T\n> Para.\n>\n> | a | b |\n> | --- | --- |\n> | 1 | 2 |\n\nAfter\n';
    const s = state(doc);
    const row = doc.indexOf('> | a');
    expect(caretOutsideTable(s, row)).toBe(row - 1);
    expect(caretOutsideTable(s, doc.indexOf('> | 1'))).toBe(doc.indexOf('\n\nAfter') + 1);
  });
});
