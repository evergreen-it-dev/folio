import { EditorSelection, EditorState, Transaction } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { isLocalEdit, singleSelectionEdit } from './tr-helpers';

const state = (anchor: number, head: number) => EditorState.create({ doc: 'hello world', selection: { anchor, head } });

describe('isLocalEdit', () => {
  it('is true with a user event and false without', () => {
    const s = state(0, 0);
    expect(isLocalEdit(s.update({ changes: { from: 0, insert: 'x' }, userEvent: 'input.type' }))).toBe(true);
    expect(isLocalEdit(s.update({ changes: { from: 0, insert: 'x' } }))).toBe(false);
    expect(isLocalEdit(s.update({ changes: { from: 0, insert: 'x' }, annotations: Transaction.remote.of(true) }))).toBe(false);
  });
});

describe('singleSelectionEdit', () => {
  it('describes typing over one selection', () => {
    const edit = singleSelectionEdit(state(0, 5).update({ changes: { from: 0, to: 5, insert: 'bye' }, userEvent: 'input.type' }));
    expect(edit?.text).toBe('bye');
    expect([edit?.sel.from, edit?.sel.to]).toEqual([0, 5]);
  });

  it('describes a deletion with empty text', () => {
    expect(singleSelectionEdit(state(6, 11).update({ changes: { from: 6, to: 11 }, userEvent: 'delete.backward' }))?.text).toBe('');
  });

  it('ignores cut, drag-move, drop and composition', () => {
    for (const userEvent of ['delete.cut', 'delete.dragged', 'input.drop', 'input.type.compose']) {
      expect(singleSelectionEdit(state(0, 5).update({ changes: { from: 0, to: 5, insert: 'x' }, userEvent }))).toBeNull();
    }
  });

  it('ignores other kinds of transaction', () => {
    expect(singleSelectionEdit(state(0, 5).update({ changes: { from: 0, to: 5, insert: 'x' } }))).toBeNull();
    expect(singleSelectionEdit(state(0, 5).update({ changes: { from: 0, to: 5, insert: 'x' }, userEvent: 'undo' }))).toBeNull();
  });

  it('needs a non-empty selection that the change replaces exactly', () => {
    expect(singleSelectionEdit(state(2, 2).update({ changes: { from: 2, insert: 'x' }, userEvent: 'input' }))).toBeNull();
    expect(singleSelectionEdit(state(0, 5).update({ changes: { from: 0, to: 3, insert: 'x' }, userEvent: 'input' }))).toBeNull();
    expect(singleSelectionEdit(state(0, 5).update({ changes: [{ from: 0, to: 5, insert: 'x' }, { from: 7, insert: 'y' }], userEvent: 'input' }))).toBeNull();
  });

  it('ignores several selection ranges', () => {
    const s = EditorState.create({
      doc: 'hello world',
      extensions: EditorState.allowMultipleSelections.of(true),
      selection: EditorSelection.create([EditorSelection.range(0, 2), EditorSelection.range(6, 8)]),
    });
    expect(singleSelectionEdit(s.update({ changes: { from: 0, to: 2, insert: 'x' }, userEvent: 'input' }))).toBeNull();
  });
});
