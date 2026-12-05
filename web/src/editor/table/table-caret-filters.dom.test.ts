// @vitest-environment jsdom
/**
 * `tablePointerGuard` (block-nav.ts) is the one transaction filter that moves a
 * caret out of a folded table's markdown. It used to share the job with a
 * second filter, `pointerCaretOutsideTables`, which worked out the target
 * differently; the cases where they differed are pinned here, as the editor
 * answers them.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState, type TransactionSpec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { liveModeFacet, livePreview, livePreviewConfig, pageContextFacet } from '../live-preview';
import { FOLIO_MARKDOWN_EXTENSIONS, markdownEditorExtensions } from '../markdown-setup';
// block-nav is imported after live-preview on purpose: the modules import each other.
import { tablePointerGuard } from '../block-nav';

const CONTEXT = { space: 'eng', pagePath: 'a.md', pageId: 'P1' };
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

type Opts = { live?: boolean; readOnly?: boolean; selection?: EditorSelection };

/** The editor as shipped: both filters mounted together. */
function mount(doc: string, pos: number, { live = true, readOnly = false, selection }: Opts = {}): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        markdownEditorExtensions(),
        livePreview,
        livePreviewConfig(live, CONTEXT),
        EditorState.readOnly.of(readOnly),
      ],
      selection: selection ?? EditorSelection.single(pos),
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

/** The filter on its own, no widgets: just the syntax tree and the live-mode switch. */
function alone(doc: string, pos: number, { live = true, readOnly = false, selection }: Opts = {}) {
  const state = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, extensions: FOLIO_MARKDOWN_EXTENSIONS }),
      liveModeFacet.of(live),
      pageContextFacet.of(CONTEXT),
      EditorState.readOnly.of(readOnly),
      // Not enabled in the shipped editor (see above); on here to show what each filter does with it.
      EditorState.allowMultipleSelections.of(true),
      tablePointerGuard,
    ],
    selection: selection ?? EditorSelection.single(pos),
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state;
}

const TABLE = ['| a | b |', '| --- | --- |', '| 1 | 2 |'].join('\n');
const DOC = `# T\n\nabove\n\n${TABLE}\n\nbelow`;
const from = DOC.indexOf(TABLE);
const to = from + TABLE.length;
const END_DOC = `# T\n\n${TABLE}`;
const START_DOC = `${TABLE}\n\nbelow`;

const pointer = (head: number, anchor = head): TransactionSpec => ({
  selection: EditorSelection.single(anchor, head),
  userEvent: 'select.pointer',
});
const keyboard = (head: number): TransactionSpec => ({ selection: EditorSelection.cursor(head), userEvent: 'select' });

/** What the author sees afterwards: the document and where the selection is. */
function after(state: EditorState) {
  const { anchor, head } = state.selection.main;
  return { doc: state.doc.toString(), anchor, head, ranges: state.selection.ranges.length };
}
const editor = (view: EditorView, spec: TransactionSpec) => {
  view.dispatch(spec);
  return after(view.state);
};
const filtered = (state: EditorState, spec: TransactionSpec) => after(state.update(spec).state);
const caretAt = (doc: string, head: number) => ({ doc, anchor: head, head, ranges: 1 });

describe('a pointer caret on a folded table', () => {
  it('goes to the line above from the upper half and the line below from the lower half', () => {
    expect(editor(mount(DOC, 0), pointer(from))).toEqual(caretAt(DOC, from - 1));
    expect(editor(mount(DOC, 0), pointer(from + 12))).toEqual(caretAt(DOC, from - 1));
    expect(editor(mount(DOC, 0), pointer(to))).toEqual(caretAt(DOC, to + 1));
  });

  it('on a table that ends the page, opens a line to write on', () => {
    const end = END_DOC.length;
    expect(editor(mount(END_DOC, 0), pointer(end))).toEqual(caretAt(`${END_DOC}\n`, end + 1));
  });

  it('on a table that ends the page of a read-only editor, goes to the line above (no line is made)', () => {
    const view = mount(END_DOC, 0, { readOnly: true });
    expect(editor(view, pointer(END_DOC.length))).toEqual(caretAt(END_DOC, END_DOC.indexOf(TABLE) - 1));
  });

  it('on a table that starts the page, goes to the line below, from either half', () => {
    expect(editor(mount(START_DOC, START_DOC.length), pointer(0))).toEqual(caretAt(START_DOC, TABLE.length + 1));
    expect(editor(mount(START_DOC, START_DOC.length), pointer(TABLE.length))).toEqual(caretAt(START_DOC, TABLE.length + 1));
  });

  it('on a read-only page that is only a table, stays where it was put', () => {
    const view = mount(TABLE, 0, { readOnly: true });
    expect(editor(view, pointer(TABLE.length))).toEqual(caretAt(TABLE, TABLE.length));
  });

  it('is left alone when the table is already showing its source (the Source button)', () => {
    const view = mount(DOC, from + 1);
    expect(editor(view, pointer(from + 5))).toEqual(caretAt(DOC, from + 5));
  });

  it('is left alone in source mode', () => {
    expect(editor(mount(DOC, 0, { live: false }), pointer(from))).toEqual(caretAt(DOC, from));
  });

  it('is left alone outside tables', () => {
    expect(editor(mount(DOC, 0), pointer(DOC.indexOf('above') + 2))).toEqual(caretAt(DOC, DOC.indexOf('above') + 2));
  });

  it('never sees several ranges: the shipped editor does not allow multiple selections', () => {
    const view = mount(DOC, 0);
    expect(view.state.facet(EditorState.allowMultipleSelections)).toBe(false);
  });

  it('a pointer move that also changes the document is still moved off the table', () => {
    const view = mount(DOC, 0);
    const result = editor(view, { changes: { from: 0, insert: 'x' }, selection: EditorSelection.cursor(from + 1 + 3), userEvent: 'select.pointer' });
    expect(result).toEqual(caretAt(`x${DOC}`, from));
  });
});

describe('a double click beside the grid and drags', () => {
  it('a word selected inside the table collapses to a caret outside it', () => {
    expect(editor(mount(DOC, 0), pointer(from + 1, from))).toEqual(caretAt(DOC, from - 1));
  });

  it('a drag from above across the table stays a selection', () => {
    expect(editor(mount(DOC, 0), pointer(from + 3, 2))).toMatchObject({ anchor: 2, head: from + 3 });
  });

  it('a range selected by the keyboard inside the table stays a range', () => {
    const view = mount(DOC, 0);
    expect(editor(view, { selection: EditorSelection.single(from + 1, from + 4), userEvent: 'select' })).toMatchObject({ anchor: from + 1, head: from + 4 });
  });

  it('select-all keeps the whole document selected', () => {
    const view = mount(DOC, 0);
    expect(editor(view, { selection: EditorSelection.single(0, DOC.length), userEvent: 'select' })).toMatchObject({ anchor: 0, head: DOC.length });
  });
});

describe('the keyboard (a selection that is not a pointer one)', () => {
  it('passes the table in the direction it was moving, whichever half it landed in', () => {
    expect(editor(mount(DOC, 0), keyboard(from))).toEqual(caretAt(DOC, to + 1));
    expect(editor(mount(DOC, 0), keyboard(to))).toEqual(caretAt(DOC, to + 1));
    expect(editor(mount(DOC, DOC.length), keyboard(from))).toEqual(caretAt(DOC, from - 1));
    expect(editor(mount(DOC, DOC.length), keyboard(to))).toEqual(caretAt(DOC, from - 1));
  });

  it('moving down into a table that ends the page opens a line to write on', () => {
    const end = END_DOC.length;
    expect(editor(mount(END_DOC, 0), keyboard(END_DOC.indexOf(TABLE)))).toEqual(caretAt(`${END_DOC}\n`, end + 1));
  });

  it('moving down into a table that ends a read-only page leaves the caret on it', () => {
    const view = mount(END_DOC, 0, { readOnly: true });
    expect(editor(view, keyboard(END_DOC.indexOf(TABLE)))).toEqual(caretAt(END_DOC, END_DOC.indexOf(TABLE)));
  });

  it('moving up into the table that starts the page is not turned around: the caret rests on it', () => {
    const view = mount(START_DOC, START_DOC.length);
    expect(editor(view, keyboard(0))).toEqual(caretAt(START_DOC, 0));
    expect(editor(mount(START_DOC, START_DOC.length), keyboard(TABLE.length))).toEqual(caretAt(START_DOC, TABLE.length));
  });

  it('moving down into the table that starts the page goes below it', () => {
    // From an empty line above, so that the table is not at the very start.
    const doc = `\n${TABLE}\n\nbelow`;
    const result = editor(mount(doc, 0), keyboard(1));
    expect(result.head).toBe(1 + TABLE.length + 1);
  });

  it('a selection without a user event (remote change, the Source button) is never moved', () => {
    expect(editor(mount(DOC, 0), { selection: EditorSelection.cursor(from) })).toEqual(caretAt(DOC, from));
  });

  it('other select events (search, undo history) are treated like the keyboard', () => {
    expect(editor(mount(DOC, 0), { selection: EditorSelection.cursor(from), userEvent: 'select.search' })).toEqual(caretAt(DOC, to + 1));
  });
});

describe('the filter on its own, without the widgets', () => {
  it('a pointer caret goes to the nearer side', () => {
    expect(filtered(alone(DOC, 0), pointer(from))).toEqual(caretAt(DOC, from - 1));
    expect(filtered(alone(DOC, 0), pointer(to))).toEqual(caretAt(DOC, to + 1));
  });

  it('the keyboard keeps going its way', () => {
    expect(filtered(alone(DOC, 0), keyboard(from))).toEqual(caretAt(DOC, to + 1));
    expect(filtered(alone(DOC, DOC.length), keyboard(to))).toEqual(caretAt(DOC, from - 1));
  });

  it('a table that ends the page gets a line to write on; read-only, the caret goes above it instead', () => {
    const end = END_DOC.length;
    expect(filtered(alone(END_DOC, 0), pointer(end))).toEqual(caretAt(`${END_DOC}\n`, end + 1));
    expect(filtered(alone(END_DOC, 0, { readOnly: true }), pointer(end))).toEqual(caretAt(END_DOC, END_DOC.indexOf(TABLE) - 1));
  });

  it('a double-clicked word inside the table collapses outside it', () => {
    expect(filtered(alone(DOC, 0), pointer(from + 1, from))).toEqual(caretAt(DOC, from - 1));
  });

  it('of several ranges, the main one decides and the rest are dropped', () => {
    const selection = EditorSelection.create([EditorSelection.cursor(3), EditorSelection.cursor(from + 2)], 1);
    expect(filtered(alone(DOC, 0), { selection, userEvent: 'select.pointer' })).toEqual(caretAt(DOC, from - 1));
  });

  it('a pointer move that also changes the document is still moved off the table', () => {
    const spec = { changes: { from: 0, insert: 'x' }, selection: EditorSelection.cursor(from + 4), userEvent: 'select.pointer' };
    expect(filtered(alone(DOC, 0), spec)).toEqual(caretAt(`x${DOC}`, from));
  });

  it('source mode and no user event change nothing', () => {
    expect(filtered(alone(DOC, 0, { live: false }), pointer(from))).toEqual(caretAt(DOC, from));
    expect(filtered(alone(DOC, 0), { selection: EditorSelection.cursor(from) })).toEqual(caretAt(DOC, from));
  });
});

describe('tables the block specs and the syntax tree see differently', () => {
  const META = '[//]: # (folio-table: bg=A1:blue)';
  const quote = (text: string) => text.split('\n').map((line) => `> ${line}`).join('\n');

  const CALLOUT = `above\n\n> [!NOTE]\n> text\n>\n${quote(TABLE)}\n\nbelow`;
  it('a table in a callout: a click on a row start goes to the line above', () => {
    const row = CALLOUT.indexOf('> | a');
    expect(editor(mount(CALLOUT, 0), pointer(row))).toEqual(caretAt(CALLOUT, row - 1));
    expect(filtered(alone(CALLOUT, 0), pointer(row))).toEqual(caretAt(CALLOUT, row - 1));
  });

  const DETAILS = `above\n\n<details>\n<summary>S</summary>\n\n${TABLE}\n\n</details>\n\nbelow`;
  const inner = DETAILS.indexOf(TABLE);
  it('a table inside a folded <details>: a click goes to the line above the table (the block specs do not list it, the syntax tree does)', () => {
    expect(filtered(alone(DETAILS, 0), pointer(inner))).toEqual(caretAt(DETAILS, inner - 1));
    expect(editor(mount(DETAILS, 0), pointer(inner))).toEqual(caretAt(DETAILS, inner - 1));
  });

  it('the keyboard is not moved off a table inside a folded <details> (the block specs do not list it)', () => {
    expect(editor(mount(DETAILS, 0), keyboard(inner))).toEqual(caretAt(DETAILS, inner));
  });

  it('a metadata line above the table is part of the block', () => {
    const doc = `above\n\n${META}\n\n${TABLE}\n\nbelow`;
    const meta = doc.indexOf(META);
    expect(editor(mount(doc, 0), pointer(meta + 3))).toEqual(caretAt(doc, meta - 1));
    expect(filtered(alone(doc, 0), pointer(meta + 3))).toEqual(caretAt(doc, meta - 1));
    // The keyboard arriving at the blank line above the block, moving up from below.
    expect(editor(mount(doc, doc.length), keyboard(meta - 1))).toEqual(caretAt(doc, meta - 1));
  });

  it('two tables with a metadata line on the second: the caret leaves the first for the blank line that belongs to the second', () => {
    const doc = `above\n\n${TABLE}\n\n${META}\n\n${TABLE}\n\nbelow`;
    const end = doc.indexOf(TABLE) + TABLE.length;
    expect(editor(mount(doc, 0), pointer(end))).toEqual(caretAt(doc, end + 1));
    expect(filtered(alone(doc, 0), pointer(end))).toEqual(caretAt(doc, end + 1));
  });

  // The pointer fallback sends the caret to the start of the line after the table, which
  // caretOffHiddenPrefix (it runs after the guard) then moves past that line's hidden marker.
  // The old order left the caret in front of the hidden marker; this is the intended fix.
  it.each([
    ['a quoted line in a callout', `> [!NOTE] Title\n${quote(TABLE)}\n>\n> after`, 1],
    ['a heading', `above\n\n${TABLE}\n# H`, 2],
    ['a level-2 heading', `above\n\n${TABLE}\n## H`, 3],
    ['a callout label', `above\n\n${TABLE}\n> [!NOTE] Title\n> body`, 10],
  ])('a double click at the end of the grid, before %s, ends past its hidden marker', (_name, doc, past) => {
    // The end of the table's last row; the next line starts one character on.
    const end = doc.indexOf('\n>\n') >= 0 ? doc.indexOf('\n>\n') : doc.indexOf(TABLE) + TABLE.length;
    for (const readOnly of [false, true]) {
      expect(editor(mount(doc, 0, { readOnly }), pointer(end, end - 2))).toEqual(caretAt(doc, end + 1 + past));
    }
  });
});
