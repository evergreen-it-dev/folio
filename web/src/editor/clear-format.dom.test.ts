// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { applyFormatEdit, clearFormatEdit, inlineFormatEdit } from './format';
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

  it('turns a link back into its text and drops the format inside it', () => {
    expect(all('[**site**](https://example.com/a)')).toBe('site');
    expect(all('**[site](https://example.com/a)**')).toBe('site');
    expect(all('a [x](https://e.com "t") b ![img](p.png)')).toBe('a x b ![img](p.png)');
    expect(all('<u>under</u> and <ins>ins</ins>')).toBe('under and ins');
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

describe('clear formatting on blocks', () => {
  function run(doc: string, from: number, to: number) {
    const view = new EditorView({
      state: EditorState.create({ doc, extensions: [markdownEditorExtensions(), formatting], selection: EditorSelection.single(from, to) }),
      parent: document.body,
    });
    views.push(view);
    let transactions = 0;
    const before = view.state;
    const dispatch = view.dispatch.bind(view);
    view.dispatch = ((...args: Parameters<EditorView['dispatch']>) => {
      transactions++;
      dispatch(...args);
    }) as EditorView['dispatch'];
    clearFormatCommand(view);
    return { text: view.state.doc.toString(), transactions, before };
  }
  const H = '## What exactly to evaluate';

  it('a whole plain heading becomes a paragraph', () => {
    expect(run(H, 0, H.length).text).toBe('What exactly to evaluate');
    expect(run(H, 3, H.length).text).toBe('What exactly to evaluate');
  });

  it('a heading written as ## **text** loses both, in one transaction', () => {
    const doc = '## **What exactly to evaluate**';
    const r = run(doc, 3, doc.length);
    expect(r.text).toBe('What exactly to evaluate');
    expect(r.transactions).toBe(1);
  });

  it('a partial selection inside a heading leaves it a heading', () => {
    expect(run('## one **two** three', 3, 14).text).toBe('## one two three');
    expect(run(H, 3, 8).text).toBe(H);
  });

  it('a whole quote becomes a paragraph, a list item stays one', () => {
    expect(run('> **q**', 0, 7).text).toBe('q');
    expect(run('- **a** b', 0, 9).text).toBe('- a b');
  });

  it('several blocks at once, a callout stays', () => {
    const doc = '# One\n\n> **two**\n\n> [!NOTE] Hi\n> body';
    expect(run(doc, 0, doc.length).text).toBe('One\n\ntwo\n\n> [!NOTE] Hi\n> body');
  });
});

describe('corrupted asterisk runs', () => {
  const bad = ['*'.repeat(22) + 'We do not do one super-session' + '*'.repeat(20), '*'.repeat(6) + 'We first agree' + '*'.repeat(8)];
  const text = bad.join('\n');
  it('Clear formatting strips uneven runs on a selected line', () => {
    expect(clear(text, 0, text.length)).toBe('We do not do one super-session\nWe first agree');
  });
  it('Clear formatting on a whole single line strips it', () => {
    expect(clear(bad[1], 0, bad[1].length)).toBe('We first agree');
  });
  it('Clear formatting on a selection of just the words strips the hugging runs', () => {
    const from = 6;
    expect(clear(bad[1], from, from + 14)).toBe('We first agree');
  });
  it('the Bold button on a corrupted line clears it and never stacks', () => {
    const t = bad[1];
    const edit = inlineFormatEdit(t, 6, 20, 'bold');
    const out = applyFormatEdit(t, edit);
    expect(out).toBe('We first agree');
    expect(out).not.toMatch(/\*{3,}/);
  });
  it('bold toggled twice returns the text and never makes runs of four', () => {
    let t = 'We first agree';
    let sel = { from: 0, to: t.length };
    for (let i = 0; i < 6; i++) {
      const e = inlineFormatEdit(t, sel.from, sel.to, 'bold');
      t = applyFormatEdit(t, e);
      sel = e.selection;
      expect(t).not.toMatch(/\*{3,}/);
    }
    expect(t).toBe('We first agree');
  });
  it('leaves a horizontal rule alone', () => {
    expect(clear('****', 0, 4)).toBe('****');
  });
});

describe('bold toggle on lines with spaces next to the closing marker', () => {
  const press = (text: string, from: number, to: number) => applyFormatEdit(text, inlineFormatEdit(text, from, to, 'bold'));
  it('takes bold off the whole visible line, whatever follows the closing marker', () => {
    for (const tail of ['', ' ', ' ', '  ']) {
      const t = `**Missing**${tail}\n- one`;
      for (const [f, e] of [[0, 11 + tail.length + 1], [2, 9], [0, 11], [2, 11 + tail.length]]) {
        expect(press(t, f, e).split('\n')[0]).toBe(`Missing${tail}`);
      }
    }
  });
  it('puts the markers on the text, spaces outside, when turning bold on', () => {
    expect(press('Missing \n- one', 0, 8)).toBe('**Missing** \n- one');
    expect(press(' Missing\n- one', 0, 8)).toBe(' **Missing**\n- one');
  });
  it('a broken `**x **` pair counts as bold: the button removes the markers', () => {
    expect(press('**Missing **', 0, 12)).toBe('Missing ');
    expect(press('**Missing **', 2, 10)).toBe('Missing ');
    expect(press('** Missing**', 0, 12)).toBe(' Missing');
  });
  it('bold next to a bold run extends it instead of writing four stars', () => {
    const t = '**N**ot enough';
    expect(applyFormatEdit(t, inlineFormatEdit(t, 5, 7, 'bold'))).toBe('**Not** enough');
    const u = 'N**ot enough**';
    expect(applyFormatEdit(u, inlineFormatEdit(u, 0, 1, 'bold'))).toBe('**Not enough**');
  });
});
