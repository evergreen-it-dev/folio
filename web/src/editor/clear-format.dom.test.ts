// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { applyFormatEdit, clearFormatEdit } from './format';
import { clearFormatCommand, formatting } from './format-toolbar';
import { markdownEditorExtensions } from './markdown-setup';

function clear(text: string, from: number, to: number): string {
  return applyFormatEdit(text, clearFormatEdit(text, from, to));
}
const all = (text: string) => clear(text, 0, text.length);

describe('clearFormatEdit', () => {
  it('removes bold, italic, underline, strike, code and highlight', () => {
    expect(all('**bold**')).toBe('bold');
    expect(all('*italic*')).toBe('italic');
    expect(all('~~gone~~')).toBe('gone');
    expect(all('++under++')).toBe('under');
    expect(all('==marked==')).toBe('marked');
    expect(all('==marked=={.green}')).toBe('marked');
    expect(all('`code`')).toBe('code');
  });

  it('removes stacked formats in one go', () => {
    expect(all('***bold italic***')).toBe('bold italic');
    expect(all('**==*both*==**')).toBe('both');
    expect(all('a **b** c *d* e ==f== g')).toBe('a b c d e f g');
  });

  it('keeps the link and its text while dropping the format inside it', () => {
    expect(all('[**site**](https://example.com/a)')).toBe('[site](https://example.com/a)');
    expect(all('**[site](https://example.com/a)**')).toBe('[site](https://example.com/a)');
  });

  it('unbolds only the selected part of a bold run', () => {
    const text = '**one two three**';
    const from = text.indexOf('two');
    expect(clear(text, from, from + 3)).toBe('**one** two **three**');
  });

  it('a caret clears the word it touches', () => {
    const text = '**one two three**';
    const at = text.indexOf('two') + 1;
    expect(clear(text, at, at)).toBe('**one** two **three**');
  });

  it('a caret on no word does nothing', () => {
    expect(clearFormatEdit('a  b', 2, 2).changes).toEqual([]);
  });

  it('plain text is left alone', () => {
    expect(clearFormatEdit('nothing here', 0, 7).changes).toEqual([]);
  });
});

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

describe('clearFormatCommand and the hotkey', () => {
  function mount(doc: string, from: number, to: number): EditorView {
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [markdownEditorExtensions(), formatting],
        selection: EditorSelection.single(from, to),
      }),
      parent: document.body,
    });
    views.push(view);
    return view;
  }

  it('clears the selection through the command', () => {
    const doc = 'x **bold** y';
    const view = mount(doc, 0, doc.length);
    clearFormatCommand(view);
    expect(view.state.doc.toString()).toBe('x bold y');
  });

  it('Mod-\\ triggers it', () => {
    const doc = '*a* ==b==';
    const view = mount(doc, 0, doc.length);
    view.contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', { key: '\\', code: 'Backslash', ctrlKey: true, bubbles: true, cancelable: true }),
    );
    expect(view.state.doc.toString()).toBe('a b');
  });
});
