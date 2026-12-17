// @vitest-environment jsdom
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { listGap } from './list-gap';
import { liveModeFacet } from './live-preview';

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function mount(doc: string, anchor: number, head = anchor): EditorView {
  const view = new EditorView({
    state: EditorState.create({ doc, selection: { anchor, head }, extensions: [liveModeFacet.of(true), listGap, markdown({ base: markdownLanguage })] }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

/** Replace [from, to) the way the keys do, with the caret where the edit leaves it. */
function edit(view: EditorView, from: number, to: number, insert: string, userEvent: string): void {
  view.dispatch({ selection: { anchor: from, head: to } });
  view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, userEvent });
}

describe('a blank line a block needs survives edits over a selection', () => {
  const quote = '> quote text\n\n> [!NOTE] Titled\n> body\n';
  const blank = quote.indexOf('\n\n') + 1; // the blank line (empty): from == to
  const marker = blank + 1;

  describe('callout under a quote', () => {
    it('Backspace over a range ending on the blank line', () => {
      const view = mount(quote, 0);
      edit(view, 4, blank, '', 'delete.backward');
      expect(view.state.doc.toString()).toBe('> qu\n\n> [!NOTE] Titled\n> body\n');
      expect(view.state.selection.main.head).toBe(4);
    });
    it('Delete over a range ending at the start of the callout', () => {
      const view = mount(quote, 0);
      edit(view, 4, marker, '', 'delete.forward');
      expect(view.state.doc.toString()).toBe('> qu\n\n> [!NOTE] Titled\n> body\n');
      expect(view.state.selection.main.head).toBe(4);
    });
    it('Enter over a range ending on the blank line', () => {
      const view = mount(quote, 0);
      edit(view, 4, blank, '\n', 'input');
      expect(view.state.doc.toString()).toBe('> qu\n\n> [!NOTE] Titled\n> body\n');
    });
    it('typing over a range ending on the blank line', () => {
      const view = mount(quote, 0);
      edit(view, 4, blank, 'x', 'input.type');
      expect(view.state.doc.toString()).toBe('> qux\n\n> [!NOTE] Titled\n> body\n');
      expect(view.state.selection.main.head).toBe(5);
    });
    it('typing over a range from a plain line above', () => {
      const doc = '> a\ntext\n\n> [!NOTE] T\n';
      const view = mount(doc, 0);
      edit(view, 6, doc.indexOf('\n\n> [!') + 1, 'zz', 'input.type');
      expect(view.state.doc.toString()).toBe('> a\ntezz\n\n> [!NOTE] T\n');
    });
  });

  describe("a table's metadata line", () => {
    const meta = '[//]: # (folio-table: bg=A1:blue)';
    it('a range ending on the blank line above it', () => {
      const doc = `Some text.\n\n${meta}\n\n| a |\n| --- |\n`;
      const view = mount(doc, 0);
      edit(view, 5, 11, '', 'delete.backward');
      expect(view.state.doc.toString()).toBe(`Some \n\n${meta}\n\n| a |\n| --- |\n`);
    });
    it('text typed on the lower of two blank lines above it', () => {
      const doc = `Some text.\n\n\n${meta}\n\n| a |\n| --- |\n`;
      const view = mount(doc, 12);
      edit(view, 12, 12, 'x', 'input.type');
      const text = view.state.doc.toString();
      expect(text).toBe(`Some text.\n\nx\n\n${meta}\n\n| a |\n| --- |\n`);
      expect(view.state.selection.main.head).toBe(13);
    });
  });

  describe('a list starting at N', () => {
    it('a range ending on the blank line above it', () => {
      const doc = 'Second x y\n\n0. zero\n1. one\n';
      const view = mount(doc, 0);
      edit(view, 7, 11, '', 'delete.backward');
      expect(view.state.doc.toString()).toBe('Second \n\n0. zero\n1. one\n');
    });
    it('typing over a range ending at the start of the item', () => {
      const doc = 'Second x y\n\n0. zero\n1. one\n';
      const view = mount(doc, 0);
      edit(view, 7, 12, 'x y', 'input.type');
      expect(view.state.doc.toString()).toBe('Second x y\n\n0. zero\n1. one\n');
    });
  });

  describe('normal edits are left alone', () => {
    it('joining two paragraphs with Backspace', () => {
      const view = mount('one\n\ntwo\n', 5);
      edit(view, 3, 4, '', 'delete.backward');
      expect(view.state.doc.toString()).toBe('one\ntwo\n');
    });
    it('deleting a whole callout on purpose', () => {
      const view = mount(quote, 0);
      edit(view, marker, quote.length, '', 'delete.backward');
      expect(view.state.doc.toString()).toBe('> quote text\n\n');
    });
    it('deleting the blank line together with the quote above, callout kept', () => {
      const view = mount(quote, 0);
      edit(view, 0, marker, '', 'delete.backward');
      expect(view.state.doc.toString()).toBe('> [!NOTE] Titled\n> body\n');
    });
    it('selecting across blocks and deleting everything', () => {
      const doc = 'Intro\n\n0. zero\n1. one\n';
      const view = mount(doc, 0);
      edit(view, 0, doc.length, '', 'delete.backward');
      expect(view.state.doc.toString()).toBe('');
    });
    it('a plain callout under a paragraph needs no blank line', () => {
      const doc = 'Text\n\n> [!NOTE] T\n';
      const view = mount(doc, 0);
      edit(view, 2, 6, '', 'delete.backward');
      expect(view.state.doc.toString()).toBe('Te> [!NOTE] T\n');
    });
    it('an edit without a user event (a collaborator) and an undo are not touched', () => {
      const view = mount(quote, 0);
      view.dispatch({ changes: { from: 4, to: blank, insert: '' } });
      expect(view.state.doc.toString()).toBe('> qu\n> [!NOTE] Titled\n> body\n');
      const view2 = mount(quote, 0);
      view2.dispatch({ changes: { from: 4, to: blank, insert: '' }, userEvent: 'undo' });
      expect(view2.state.doc.toString()).toBe('> qu\n> [!NOTE] Titled\n> body\n');
    });
  });
});

describe('review fixes', () => {
  const key = (view: EditorView, k: string) => view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

  describe('blocks inside a quote or callout keep one `>`', () => {
    const doc = '> [!NOTE]\n> text here\n>\n> 2. two\n> 3. three\n';
    const gapLine = doc.indexOf('\n>\n') + 1; // the `>` line
    const item = doc.indexOf('> 2.');
    it('a range ending on the `>` line', () => {
      const view = mount(doc, 0);
      edit(view, doc.indexOf('here'), gapLine + 1, '', 'delete.backward');
      expect(view.state.doc.toString()).toBe('> [!NOTE]\n> text \n>\n> 2. two\n> 3. three\n');
    });
    it('a range ending at the start of the item', () => {
      const view = mount(doc, 0);
      edit(view, doc.indexOf('here'), item, '', 'delete.backward');
      expect(view.state.doc.toString()).toBe('> [!NOTE]\n> text \n>\n> 2. two\n> 3. three\n');
    });
    it('a metadata line inside a callout', () => {
      const meta = '> [!NOTE]\n> Text.\n>\n> [//]: # (folio-table: bg=A1:blue)\n>\n> | a |\n> | --- |\n';
      const view = mount(meta, 0);
      edit(view, meta.indexOf('xt.'), meta.indexOf('> [//]'), '', 'delete.backward');
      expect(view.state.doc.toString()).toBe('> [!NOTE]\n> Te\n>\n> [//]: # (folio-table: bg=A1:blue)\n>\n> | a |\n> | --- |\n');
      const view2 = mount(meta, 0);
      edit(view2, meta.indexOf('xt.'), meta.indexOf('>\n> [//]') + 1, '', 'delete.backward');
      expect(view2.state.doc.toString()).toBe('> [!NOTE]\n> Te\n>\n> [//]: # (folio-table: bg=A1:blue)\n>\n> | a |\n> | --- |\n');
    });
  });

  it('a loose ordered list keeps no phantom protection: the blank before `2.` can go', () => {
    const doc = '1. Step one\n\n   Explanation.\n\n2. Step two\n';
    const view = mount(doc, 0);
    const blank = doc.indexOf('\n\n2.') + 1;
    edit(view, blank, blank + 1, '', 'delete.forward');
    expect(view.state.doc.toString()).toBe('1. Step one\n\n   Explanation.\n2. Step two\n');
    const lazy = '1. Step\ncontinued\n\n2. Two\n';
    const v2 = mount(lazy, 0);
    edit(v2, 14, 19, '', 'delete.backward');
    expect(v2.state.doc.toString()).toBe('1. Step\ncontin2. Two\n');
  });

  it('code is left alone', () => {
    const doc = '```\n> quote\n\n> [!NOTE] x\nfoo\n\n2. bar\n```\n';
    const view = mount(doc, 0);
    edit(view, 7, doc.indexOf('> [!NOTE]'), '', 'delete.backward');
    expect(view.state.doc.toString()).toBe('```\n> q> [!NOTE] x\nfoo\n\n2. bar\n```\n');
    const v2 = mount(doc, 0);
    const bar = doc.indexOf('2. bar');
    edit(v2, doc.indexOf('oo\n\n2.'), bar, '', 'delete.backward');
    expect(v2.state.doc.toString()).toBe('```\n> quote\n\n> [!NOTE] x\nf2. bar\n```\n');
  });

  it('a bare `>` line is not a separator for a callout', () => {
    const doc = '> [!NOTE] A\n> body\n>\n> [!TIP] B\n';
    const view = mount(doc, 0);
    edit(view, doc.indexOf('dy'), doc.indexOf('> [!TIP]'), '', 'delete.backward');
    expect(view.state.doc.toString()).toBe('> [!NOTE] A\n> bo> [!TIP] B\n');
  });

  describe('Backspace at the start of a protected block changes nothing', () => {
    it('a list item: the caret goes to the end of the lead-in', () => {
      const doc = 'Intro:\n\n2. a\n';
      const view = mount(doc, 8);
      view.dispatch({ selection: { anchor: 8 } });
      key(view, 'Backspace');
      expect(view.state.doc.toString()).toBe(doc);
      expect(view.state.selection.main.head).toBe(6);
    });
    it('a metadata line: the caret goes onto the blank line', () => {
      const doc = 'Text.\n\n[//]: # (folio-table: bg=A1:blue)\n\n| a |\n| --- |\n';
      const view = mount(doc, 7);
      view.dispatch({ selection: { anchor: 7 } });
      key(view, 'Backspace');
      expect(view.state.doc.toString()).toBe(doc);
      expect(view.state.selection.main.head).toBe(6);
    });
    it('a callout under a quote', () => {
      const doc = '> a\n\n> [!NOTE] b\n';
      const view = mount(doc, 0);
      view.dispatch({ selection: { anchor: 5 } });
      key(view, 'Backspace');
      expect(view.state.doc.toString()).toBe(doc);
      expect(view.state.selection.main.head).toBe(4);
    });
  });

  describe('an IME composition', () => {
    it('is left alone while it runs and repaired when it ends', async () => {
      const doc = 'Intro text\n\n0. zero\n1. one\n';
      const view = mount(doc, 6);
      view.contentDOM.dispatchEvent(new Event('compositionstart'));
      view.dispatch({ changes: { from: 6, to: 12, insert: 'é' }, userEvent: 'input.type.compose' });
      expect(view.state.doc.toString()).toBe('Intro é0. zero\n1. one\n');
      view.contentDOM.dispatchEvent(new Event('compositionend'));
      await new Promise((r) => setTimeout(r, 150));
      expect(view.state.doc.toString()).toBe('Intro é\n\n0. zero\n1. one\n');
    });
  });
});
