// @vitest-environment jsdom
/**
 * The caret never rests in front of a callout's label or in a body line's
 * hidden `> `: typed there, text went before the marker and broke the block.
 */
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';

const DOC = 'Para.\n\n> [!NOTE]\n> Body one.\n> Body two.\n\n> [!TIP] Titled\n> Tip.\n';
const lineStart = (n: number) => DOC.split('\n').slice(0, n - 1).reduce((sum, l) => sum + l.length + 1, 0);

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function mount(head: number, live = true, doc = DOC): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(live, { space: 'eng', pagePath: 'a.md', pageId: 'P1' })],
      selection: EditorSelection.single(head),
    }),
    parent: document.body,
  });
  views.push(view);
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  return view;
}

const go = (view: EditorView, head: number, userEvent = 'select') => {
  view.dispatch({ selection: EditorSelection.cursor(head), userEvent });
  return view.state.selection.main.head;
};

describe('caret off a callout line’s hidden lead', () => {
  it('a body line’s column 0 (Down arrow, a click) goes to the start of its text', () => {
    const body = lineStart(4);
    expect(go(mount(0), body)).toBe(body + 2);
    expect(go(mount(0), body, 'select.pointer')).toBe(body + 2);
  });

  it('a marker line goes to its title, or to its end without one', () => {
    const untitled = lineStart(3);
    expect(go(mount(0), untitled)).toBe(untitled + '> [!NOTE]'.length);
    expect(go(mount(0), untitled + 2)).toBe(untitled + '> [!NOTE]'.length);
    const titled = lineStart(7);
    expect(go(mount(0), titled)).toBe(titled + '> [!TIP] '.length);
  });

  it('Left from the start of the text moves on to the line above instead of sticking', () => {
    const body = lineStart(5);
    const view = mount(body + 2);
    expect(go(view, body)).toBe(body - 1);
    const titled = lineStart(7);
    const onTitle = mount(titled + '> [!TIP] '.length);
    expect(go(onTitle, titled + '> [!TIP]'.length)).toBe(titled - 1);
  });

  it('leaves source mode and ranges alone', () => {
    const body = lineStart(4);
    expect(go(mount(0, false), body)).toBe(body);
    const view = mount(0);
    view.dispatch({ selection: EditorSelection.range(0, body), userEvent: 'select' });
    expect(view.state.selection.main.head).toBe(body);
  });

});

describe('caret off a heading’s hidden `## `', () => {
  const HEADINGS = '# Title\n\nText.\n\n## Second\n\n> [!NOTE]\n> ## Inside\n';
  const at = (text: string) => HEADINGS.indexOf(text);

  it('the top of the page (Cmd+Up) lands at the start of the title text, not before `# `', () => {
    const view = mount(5, true, HEADINGS);
    expect(go(view, 0)).toBe(2);
  });

  it('a heading line start goes to its text; Left from there goes on to the line above', () => {
    const line = at('## Second');
    expect(go(mount(0, true, HEADINGS), line)).toBe(line + 3);
    const view = mount(line + 3, true, HEADINGS);
    expect(go(view, line)).toBe(line - 1);
  });

  it('a heading inside a callout skips both hidden prefixes', () => {
    const line = at('> ## Inside');
    expect(go(mount(0, true, HEADINGS), line)).toBe(line + 5);
    expect(go(mount(0, true, HEADINGS), line + 2)).toBe(line + 5);
  });
});
