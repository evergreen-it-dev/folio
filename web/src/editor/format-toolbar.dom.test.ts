// @vitest-environment jsdom
/**
 * Formatting commands inside a real editor. The document-level floating bar
 * was removed because mounting it over a selection moved the perceived caret;
 * the pinned toolbar and hotkeys still drive these same commands.
 */
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { ySyncAnnotation } from 'y-codemirror.next';
import { afterEach, describe, expect, it } from 'vitest';
import { statusEdit, LINK_KEY, formatCommand, isFormatActive, linkCommand, quoteCommand, highlightColorCommand } from './format-toolbar';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';

/** Views are destroyed in `afterEach`: a live one keeps CodeMirror's measuring
    loop running, and jsdom has nothing for it to measure. */
const views: EditorView[] = [];

function mount(doc: string, from = 0, to = doc.length): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        markdownEditorExtensions(),
        livePreview,
        livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' }),
      ],
      selection: EditorSelection.single(from, to),
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const bar = (): HTMLElement | null =>
  Array.from(document.querySelectorAll<HTMLElement>('.cm-folio-format')).find(
    (element) => element.closest('.cm-folio-toolbar') === null,
  ) ?? null;

afterEach(() => {
  document.querySelector('.folio-link-pop__input')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

describe('the document-level floating bar', () => {
  // Back by the owner's request (24.09.2026): a selection is where the
  // formatting decision is made, and the pinned strip is far from it.
  it('mounts over a selection and goes when it collapses', () => {
    const view = mount('hello world', 0, 5);
    expect(bar()).toBeTruthy();
    view.dispatch({ selection: EditorSelection.single(3) });
    expect(bar()).toBeNull();
  });
});

describe('commands', () => {
  const write = (doc: string, run: (view: EditorView) => void, from = 0, to = doc.length) => {
    const view = mount(doc, from, to);
    run(view);
    return view.state.doc.toString();
  };

  it('paints a highlight colour, and takes it off again', () => {
    expect(write('x', (v) => highlightColorCommand('green')(v))).toBe('==x=={.green}');
    expect(write('x', (v) => highlightColorCommand('yellow')(v))).toBe('==x==');
    expect(write('a ==x=={.green} b', (v) => highlightColorCommand('none')(v), 4, 5)).toBe('a x b');
  });

  it('un-bolds the selected tail of a bold run by splitting it', () => {
    expect(write('**A sel** c', (v) => formatCommand('bold')(v), 4, 7)).toBe('**A** sel c');
  });

  it('writes every inline format the toolbar offers', () => {
    expect(write('x', (v) => formatCommand('bold')(v))).toBe('**x**');
    expect(write('x', (v) => formatCommand('italic')(v))).toBe('*x*');
    expect(write('x', (v) => formatCommand('underline')(v))).toBe('++x++');
    expect(write('x', (v) => formatCommand('strike')(v))).toBe('~~x~~');
    expect(write('x', (v) => formatCommand('code')(v))).toBe('`x`');
    expect(write('x', (v) => formatCommand('highlight')(v))).toBe('==x==');
  });

  it('toggles a format back off', () => {
    const view = mount('word', 0, 4);
    formatCommand('bold')(view);
    expect(view.state.doc.toString()).toBe('**word**');
    formatCommand('bold')(view);
    expect(view.state.doc.toString()).toBe('word');
  });

  it('touches only the selected part of a long document', () => {
    const doc = `${'lorem '.repeat(200)}target tail`;
    const at = doc.indexOf('target');
    expect(write(doc, (v) => formatCommand('code')(v), at, at + 6)).toContain('`target` tail');
  });

  it('opens the link popover and writes nothing until a target is chosen', () => {
    const view = mount('word', 0, 4);
    expect(linkCommand(view)).toBe(true);
    expect(view.state.doc.toString()).toBe('word'); // no `[word]()` left behind
    expect(document.querySelector('.folio-link-pop')).toBeTruthy();
    document.querySelector<HTMLInputElement>('.folio-link-pop__input')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    expect(document.querySelector('.folio-link-pop')).toBeNull();
    expect(view.state.doc.toString()).toBe('word');
  });

  it('answers the link hotkey, which is not the quick switcher\'s ⌘K', () => {
    expect(LINK_KEY).toBe('Mod-Shift-k');
    const view = mount('word', 0, 4);
    // Shift+K types «K», so CodeMirror has to fall back to the physical key to
    // resolve the binding — `keyCode` is what it reads for that, and it is why
    // this binding works on a Cyrillic layout where an Alt one would not.
    // jsdom reports no platform, so `Mod` here is Ctrl.
    view.contentDOM.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'K',
        keyCode: 75,
        shiftKey: true,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(document.querySelector('.folio-link-pop')).toBeTruthy();
    expect(view.state.doc.toString()).toBe('word');
  });

  it('quotes and unquotes whole lines', () => {
    const view = mount('one\ntwo', 0, 7);
    quoteCommand(view);
    expect(view.state.doc.toString()).toBe('> one\n> two');
    quoteCommand(view);
    expect(view.state.doc.toString()).toBe('one\ntwo');
  });
});

describe('a format button with a caret and nothing selected', () => {
  const caretAt = (doc: string, at: number) => mount(doc, at, at);
  const text = (view: EditorView) => view.state.doc.toString();
  const buttons = [
    ['bold', '****', (v: EditorView) => formatCommand('bold')(v)],
    ['strike', '~~~~', (v: EditorView) => formatCommand('strike')(v)],
    ['highlight', '====', (v: EditorView) => formatCommand('highlight')(v)],
    ['colour', '===={.green}', (v: EditorView) => highlightColorCommand('green')(v)],
  ] as const;

  it.each(buttons)('%s: writes the pair, and typing into it keeps it', (_name, pair, press) => {
    const view = caretAt('a b', 1);
    press(view);
    expect(text(view)).toBe(`a${pair} b`);
    const at = view.state.selection.main.from;
    view.dispatch({ changes: { from: at, insert: 'x' }, selection: EditorSelection.cursor(at + 1), userEvent: 'input.type' });
    view.dispatch({ selection: EditorSelection.cursor(0) });
    expect(text(view)).toMatch(/^a(\*\*x\*\*|~~x~~|==x==(\{\.green\})?) b$/);
  });

  it.each(buttons)('%s: takes the empty pair out when the caret leaves it', (_name, _pair, press) => {
    const view = caretAt('one two', 3);
    press(view);
    expect(text(view)).not.toBe('one two');
    view.dispatch({ selection: EditorSelection.cursor(0) });
    expect(text(view)).toBe('one two');
    expect(view.state.selection.main.head).toBe(0);
  });

  it('two formats at one caret: both pairs go together, or both stay when something is typed', () => {
    const view = caretAt('one two', 3);
    formatCommand('bold')(view);
    formatCommand('italic')(view);
    expect(text(view)).toBe('one****** two');
    view.dispatch({ selection: EditorSelection.cursor(0) });
    expect(text(view)).toBe('one two');

    const typed = caretAt('one two', 3);
    formatCommand('bold')(typed);
    formatCommand('strike')(typed);
    expect(text(typed)).toBe('one**~~~~** two');
    const at = typed.state.selection.main.from;
    typed.dispatch({ changes: { from: at, insert: 'x' }, selection: EditorSelection.cursor(at + 1), userEvent: 'input.type' });
    typed.dispatch({ selection: EditorSelection.cursor(0) });
    expect(text(typed)).toBe('one**~~x~~** two');
  });

  it('three formats go on Escape and blur, and the same button twice takes its own pair out', () => {
    const view = caretAt('one two', 3);
    formatCommand('bold')(view);
    formatCommand('highlight')(view);
    formatCommand('strike')(view);
    expect(text(view)).toBe('one**==~~~~==** two');
    formatCommand('strike')(view);
    expect(text(view)).toBe('one**====** two');
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
    expect(text(view)).toBe('one two');
  });

  it('does not treat a blank line inside a fence or an HTML block as prose', () => {
    for (const [doc, at] of [['```\ncode\n\nmore\n```', 10], ['<pre>\na\n\nb\n</pre>', 7]] as const) {
      for (const [, , press] of buttons) {
        const view = caretAt(doc, at);
        press(view);
        expect(text(view)).toBe(doc);
      }
    }
  });

  it('keeps the author\'s selection on the same text when it is extended out of an open pair', () => {
    const right = caretAt('one two', 3);
    formatCommand('bold')(right);
    right.dispatch({ selection: EditorSelection.single(5, 11) });
    expect(text(right)).toBe('one two');
    const sel = right.state.selection.main;
    expect(right.state.sliceDoc(sel.from, sel.to)).toBe(' two');

    const left = caretAt('one two', 3);
    formatCommand('bold')(left);
    left.dispatch({ selection: EditorSelection.single(5, 0) });
    const l = left.state.selection.main;
    expect(text(left)).toBe('one two');
    expect(left.state.sliceDoc(l.from, l.to)).toBe('one');
  });

  it('never acts on a transaction that came from a collaborator or an undo', () => {
    const view = caretAt('one two', 3);
    formatCommand('bold')(view);
    view.dispatch({ selection: EditorSelection.cursor(0), annotations: ySyncAnnotation.of({} as never) });
    expect(text(view)).toBe('one**** two');
    view.dispatch({ selection: EditorSelection.cursor(1), userEvent: 'undo' });
    expect(text(view)).toBe('one**** two');
    view.dispatch({ selection: EditorSelection.cursor(0) });
    expect(text(view)).toBe('one two');
  });

  it('takes the empty pair out on Escape, and on blur', () => {
    const view = caretAt('one two', 3);
    formatCommand('bold')(view);
    expect(text(view)).toBe('one**** two');
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
    expect(text(view)).toBe('one two');
    formatCommand('strike')(view);
    expect(text(view)).toBe('one~~~~ two');
    view.contentDOM.dispatchEvent(new FocusEvent('blur'));
    expect(text(view)).toBe('one two');
  });

  it('keeps the caret where it moved to when the pair goes', () => {
    const view = caretAt('one two', 3);
    formatCommand('bold')(view);
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    expect(text(view)).toBe('one two');
    expect(view.state.selection.main.head).toBe(7);
  });

  it('writes nothing in raw HTML, in a heading or list lead, or in inline code', () => {
    for (const [doc, at] of [['one\n\n<details>\n\ntwo', 8], ['# h', 1], ['- a', 1], ['> one\n>\n> two', 6], ['a `done` b', 5]] as const) {
      for (const [, , press] of buttons) {
        const view = caretAt(doc, at);
        press(view);
        expect(text(view)).toBe(doc);
      }
    }
  });

  it('still opens a pair on an empty quote line, which is removed again if nothing is typed', () => {
    const view = caretAt('> one\n>\n> two', 7);
    formatCommand('highlight')(view);
    expect(text(view)).toBe('> one\n>====\n> two');
    view.dispatch({ selection: EditorSelection.cursor(0) });
    expect(text(view)).toBe('> one\n>\n> two');
  });

  it('skips blank quote lines and raw HTML lines in a range', () => {
    expect(
      (() => {
        const doc = '> one\n>\n> two\n\n<details>\n\nthree';
        const view = mount(doc, 0, doc.length);
        formatCommand('highlight')(view);
        highlightColorCommand('green')(view);
        return text(view);
      })(),
    ).toBe('> ==one=={.green}\n>\n> ==two=={.green}\n\n<details>\n\n==three=={.green}');
  });
});

describe('live preview of ++underline++', () => {
  it('hides the marks, underlines the text, and the button state follows the tree', () => {
    const view = mount('a ++u++ and **++b++** z', 6, 6);
    const text = view.contentDOM.textContent ?? '';
    expect(text).not.toContain('+');
    expect(text).not.toContain('*');
    expect([...view.contentDOM.querySelectorAll('.cm-md-ins')].map((el) => el.textContent)).toEqual(['u', 'b']);
    expect(isFormatActive(view.state, 'underline')).toBe(true);
    const outside = mount('a ++u++ and', 0, 0);
    expect(isFormatActive(outside.state, 'underline')).toBe(false);
  });

  it('puts ++ INSIDE bold when the selection starts on the hidden ** (the crossing the <ins> button wrote)', () => {
    const doc = '**Goal #1** rest';
    const view = mount(doc, 0, '**Goal #1'.length);
    formatCommand('underline')(view);
    expect(view.state.doc.toString()).toBe('**++Goal #1++** rest');
    formatCommand('underline')(view);
    expect(view.state.doc.toString()).toBe(doc);
  });
});

describe('live preview of the HTML formats', () => {
  it('renders <ins> and <mark> instead of showing their tags', () => {
    const view = mount('a <ins>u</ins> and <mark>h</mark> b', 0, 0);
    const text = view.contentDOM.textContent ?? '';
    expect(text).not.toContain('<ins>');
    expect(text).not.toContain('<mark>');
    expect(view.contentDOM.querySelector('.cm-md-ins')?.textContent).toBe('u');
    expect(view.contentDOM.querySelector('.cm-md-mark')?.textContent).toBe('h');
  });

  it('keeps the tags hidden when the caret is inside them', () => {
    const view = mount('a <ins>u</ins> b', 8, 8);
    expect(view.contentDOM.textContent).not.toContain('<ins>');
  });

  it('leaves an unpaired tag as plain source', () => {
    const view = mount('a <mark>u b', 0, 0);
    expect(view.contentDOM.textContent).toContain('<mark>');
  });
});

describe('statusEdit (the cell bar)', () => {
  const apply = (text: string, from: number, to: number, color: 'green' | 'grey') => {
    const edit = statusEdit(text, from, to, color);
    let out = text;
    for (const c of [...edit.changes].reverse()) out = out.slice(0, c.from) + c.insert + out.slice(c.to ?? c.from);
    return out;
  };
  it('wraps the selection, keeping padding outside', () => {
    expect(apply('a  Live b', 1, 8, 'green')).toBe('a  :status[Live]{color=green} b');
  });
  it('recolours a selection that is already a tag', () => {
    expect(apply(':status[Live]{color=green}', 0, 26, 'grey')).toBe(':status[Live]');
  });
  it('does nothing for a blank selection', () => {
    expect(apply('   ', 0, 3, 'green')).toBe('   ');
  });
});
