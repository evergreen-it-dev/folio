import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { ensureProtectedPageTitle, pageTitleRepair, protectPageTitle, titleClickSelection } from './protected-title';

describe('protected page title', () => {
  it('repairs an erased title without losing the body', () => {
    expect(ensureProtectedPageTitle('Body\n', 'Page')).toBe('# Page\n\nBody\n');
    expect(ensureProtectedPageTitle('#   \nBody', 'Page')).toBe('#   Page\nBody');
    expect(ensureProtectedPageTitle('#\nBody', 'Page')).toBe('# Page\nBody');
  });

  it('repairs by inserting only, and fills an empty heading only when asked', () => {
    // The repair used to delete the whole text and insert a repaired copy: typing that met it from another tab merged
    // into the deleted copy, and Undo had nothing to go back into (Chrome check, 14.12.2026).
    expect(pageTitleRepair('Body', 'Page')).toEqual({ from: 0, insert: '# Page\n\n' });
    expect(pageTitleRepair('# \n\nBody', 'Page')).toEqual({ from: 2, insert: 'Page' });
    expect(pageTitleRepair('\n#\nBody', 'Page')).toEqual({ from: 2, insert: ' Page' });
    expect(pageTitleRepair('# \n\nBody', 'Page', { fillEmpty: false })).toBeNull();
    expect(pageTitleRepair('Body', 'Page', { fillEmpty: false })).toEqual({ from: 0, insert: '# Page\n\n' });
    expect(pageTitleRepair('# Title\n\nBody', 'Other')).toBeNull();
    expect(pageTitleRepair('Body', '  ')).toEqual({ from: 0, insert: '# Untitled\n\n' });
  });

  it('takes an H1 below blank lines as the title (no duplicate), and never eats a `##` line', () => {
    expect(ensureProtectedPageTitle('\n# Tabs\n\nBody', 'Tabs')).toBe('\n# Tabs\n\nBody');
    expect(ensureProtectedPageTitle('\n\n# Tabs', 'Other')).toBe('\n\n# Tabs');
    expect(ensureProtectedPageTitle('## Section\n\nBody', 'Page')).toBe('# Page\n\n## Section\n\nBody');
  });

  it('does not guard a page whose first line is not its H1: a blank line above the heading stays editable', () => {
    let state = EditorState.create({ doc: '\n# Tabs\n\nBody', extensions: [protectPageTitle()] });
    state = state.update({ changes: { from: state.doc.length, insert: ' more' }, userEvent: 'input.type' }).state;
    expect(state.doc.toString()).toBe('\n# Tabs\n\nBody more');
    state = state.update({ changes: { from: 0, to: 1 }, userEvent: 'delete.backward' }).state;
    expect(state.doc.toString()).toBe('# Tabs\n\nBody more');
  });

  it('allows renaming but rejects deleting H1 and its line boundary', () => {
    let state = EditorState.create({ doc: '# Old\n\nBody', extensions: [protectPageTitle()] });
    state = state.update({ changes: { from: 2, to: 5, insert: 'New' }, userEvent: 'input.type' }).state;
    expect(state.doc.toString()).toBe('# New\n\nBody');

    // Cutting the whole first line (marker included) clears the title for
    // retyping — the marker itself comes back, the body stays.
    state = state.update({ changes: { from: 0, to: 5 }, userEvent: 'delete.cut' }).state;
    expect(state.doc.toString()).toBe('# \n\nBody');
    state = state.update({ changes: { from: 2, insert: 'New' }, userEvent: 'input.type' }).state;
    expect(state.doc.toString()).toBe('# New\n\nBody');

    // Joining the title with the paragraph below is still refused.
    state = state.update({ changes: { from: 5, to: 6 }, userEvent: 'delete.backward' }).state;
    expect(state.doc.toString()).toBe('# New\n\nBody');
  });

  it('Ctrl+A → Delete clears the body but keeps the title; paste over everything keeps it too', () => {
    let state = EditorState.create({ doc: '# Old\n\nBody text', extensions: [protectPageTitle()] });
    state = state.update({ changes: { from: 0, to: state.doc.length }, userEvent: 'delete.selection' }).state;
    expect(state.doc.toString()).toBe('# Old\n\n');
    expect(state.selection.main.head).toBe('# Old\n\n'.length);

    state = state.update({ changes: { from: 0, to: state.doc.length, insert: 'pasted **md**\n- item' }, userEvent: 'input.paste' }).state;
    expect(state.doc.toString()).toBe('# Old\n\npasted **md**\n- item');

    // A pasted document that brings its own H1 is taken as-is.
    state = state.update({ changes: { from: 0, to: state.doc.length, insert: '# Fresh\n\nnew body' }, userEvent: 'input.paste' }).state;
    expect(state.doc.toString()).toBe('# Fresh\n\nnew body');
  });

  it('lets Ctrl+A and typing replace the title of a page that is only its title', () => {
    // A freshly created page holds nothing but `# New page`; selecting all and
    // typing must retype the title, not keep the old one and make the typed
    // text the first paragraph (owner, 13.12.2026).
    let state = EditorState.create({ doc: '# New page\n', extensions: [protectPageTitle()] });
    state = state.update({ changes: { from: 0, to: state.doc.length, insert: 'My new title' }, userEvent: 'input' }).state;
    expect(state.doc.toString()).toBe('# My new title');

    // A multiline paste over such a page is a document, not a title: the old
    // title stays above it, as before.
    let multiline = EditorState.create({ doc: '# New page\n', extensions: [protectPageTitle()] });
    multiline = multiline.update({ changes: { from: 0, to: multiline.doc.length, insert: 'First line\n\nA body.' }, userEvent: 'input.paste' }).state;
    expect(multiline.doc.toString()).toBe('# New page\n\nFirst line\n\nA body.');
  });

  it('keeps one marker when the caret sits in front of it and text is typed there', () => {
    // Source mode shows the structural `# `. Typing at the very start of the line used to prepend another marker,
    // so the marker stayed in the text ("# X# Title") and the title grew an extra "#" with every edit.
    let state = EditorState.create({ doc: '# Title\n\nBody', extensions: [protectPageTitle()] });
    state = state.update({ changes: { from: 0, insert: 'X' }, selection: { anchor: 1 }, userEvent: 'input.type' }).state;
    expect(state.doc.toString()).toBe('# XTitle\n\nBody');
    expect(state.selection.main.head).toBe(3);
    state = state.update({ changes: { from: 3, insert: 'Y' }, selection: { anchor: 4 }, userEvent: 'input.type' }).state;
    expect(state.doc.toString()).toBe('# XYTitle\n\nBody');
  });

  it('restores the separating space instead of adding a second marker', () => {
    let state = EditorState.create({ doc: '# Title\n\nBody', extensions: [protectPageTitle()] });
    // Backspace on the space after `#`.
    state = state.update({ changes: { from: 1, to: 2 }, userEvent: 'delete.backward' }).state;
    expect(state.doc.toString()).toBe('# Title\n\nBody');
    // Typing over that space keeps the typed text in the title.
    state = state.update({ changes: { from: 1, to: 2, insert: 'X' }, userEvent: 'input.type' }).state;
    expect(state.doc.toString()).toBe('# XTitle\n\nBody');
  });

  it('lets the title be emptied to retype it, and puts the marker back when it was typed over', () => {
    let state = EditorState.create({ doc: '# Old\n\nBody', extensions: [protectPageTitle()] });
    // Backspace over the whole title text: «# » alone is allowed mid-rename.
    state = state.update({ changes: { from: 2, to: 5 }, userEvent: 'delete.backward' }).state;
    expect(state.doc.toString()).toBe('# \n\nBody');
    state = state.update({ changes: { from: 2, insert: 'Fresh' }, userEvent: 'input.type' }).state;
    expect(state.doc.toString()).toBe('# Fresh\n\nBody');
    // Whole first line (marker included) selected and typed over: marker restored.
    state = state.update({ changes: { from: 0, to: 7, insert: 'Typed' }, userEvent: 'input.type' }).state;
    expect(state.doc.toString()).toBe('# Typed\n\nBody');
  });
});

describe('multi-click on the page title', () => {
  const state = EditorState.create({ doc: '# Tasks and requests for 30 days\n\nBody text' });
  const text = (sel: { anchor: number; head: number } | null) => (sel ? state.sliceDoc(sel.anchor, sel.head) : null);

  it('selects the word on two clicks and the whole title text on three', () => {
    const pos = state.doc.toString().indexOf('requests') + 3;
    expect(text(titleClickSelection(state, pos, 2))).toBe('requests');
    expect(text(titleClickSelection(state, pos, 3))).toBe('Tasks and requests for 30 days');
  });

  it('never reaches past the line break or into the hidden marker', () => {
    const end = state.doc.line(1).to;
    expect(text(titleClickSelection(state, end, 3))).toBe('Tasks and requests for 30 days');
    expect(text(titleClickSelection(state, 1, 2))).toBe('Tasks');
  });

  it('leaves other lines to the default selection', () => {
    expect(titleClickSelection(state, state.doc.length - 2, 2)).toBeNull();
  });
});
