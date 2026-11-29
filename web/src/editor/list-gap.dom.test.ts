// @vitest-environment jsdom
import { EditorState, Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { isCalloutGap, isTableAttrGap, listGap } from './list-gap';
import { liveModeFacet } from './live-preview';

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function mount(doc: string, anchor: number): EditorView {
  const view = new EditorView({
    state: EditorState.create({ doc, selection: { anchor }, extensions: [liveModeFacet.of(true), listGap] }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

describe('list gap', () => {
  it('Enter at the end of the lead-in moves onto the separator instead of adding a line', () => {
    const doc = 'Intro:\n\n2. a\n';
    const view = mount(doc, 6);
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(view.state.doc.toString()).toBe(doc);
    expect(view.state.selection.main.head).toBe(7);
  });

  it('text typed on the separator keeps a separator under it', () => {
    const view = mount('Intro:\n\n2. a\n', 7);
    const handled = view.state.facet(EditorView.inputHandler).some((h) => h(view, 7, 7, 'x', () => view.state.update({ changes: { from: 7, insert: 'x' } })));
    expect(handled).toBe(true);
    expect(view.state.doc.toString()).toBe('Intro:\nx\n\n2. a\n');
  });
  it('Backspace on the opened separator steps back without deleting it', () => {
    const doc = 'Intro:\n\n2. a\n';
    const view = mount(doc, 7);
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    expect(view.state.doc.toString()).toBe(doc);
    expect(view.state.selection.main.head).toBe(6);
  });

  it('a pointer caret on the separator goes back to the end of the lead-in', () => {
    const view = mount('Intro:\n\n2. a\n', 0);
    view.dispatch({ selection: { anchor: 7 }, userEvent: 'select.pointer' });
    expect(view.state.selection.main.head).toBe(6);
  });

  it('a drag or shift-click that ends on the separator keeps its head off it', () => {
    const doc = 'Intro:\n\n2. a\n';
    const view = mount(doc, 0);
    // Dragging up from the list item: the head lands on the folded separator line.
    view.dispatch({ selection: { anchor: 11, head: 7 }, userEvent: 'select.pointer' });
    expect(view.state.selection.main.anchor).toBe(11);
    expect(view.state.selection.main.head).toBe(6);
    // A selection made by the keyboard is left alone.
    view.dispatch({ selection: { anchor: 11, head: 7 }, userEvent: 'select' });
    expect(view.state.selection.main.head).toBe(7);
  });

  describe("the blank line above a table's folio-table line", () => {
    const doc = 'Some text.\n\n[//]: # (folio-table: bg=A1:blue)\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n';
    const key = (view: EditorView, key: string) =>
      view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

    it('Backspace on it steps back to the text instead of melting the metadata line into it', () => {
      const view = mount(doc, 11);
      key(view, 'Backspace');
      expect(view.state.doc.toString()).toBe(doc);
      expect(view.state.selection.main.head).toBe(10);
    });

    it('Delete at the end of the text above keeps it', () => {
      const view = mount(doc, 10);
      key(view, 'Delete');
      expect(view.state.doc.toString()).toBe(doc);
    });

    it('text typed on it keeps a blank line under it', () => {
      const view = mount(doc, 11);
      const handled = view.state.facet(EditorView.inputHandler).some((h) => h(view, 11, 11, 'x', () => view.state.update({ changes: { from: 11, insert: 'x' } })));
      expect(handled).toBe(true);
      expect(view.state.doc.toString()).toBe(doc.replace('\n\n[//]', '\nx\n\n[//]'));
    });

    it('in a list item and in a callout too, but not under a heading', () => {
      const list = '- item\n\n[//]: # (folio-table: bg=A1:blue)\n\n| a |\n| --- |\n';
      key(mount(list, 7), 'Backspace');
      expect(views[views.length - 1].state.doc.toString()).toBe(list);
      const quoted = '> [!NOTE]\n> Text.\n>\n> [//]: # (folio-table: bg=A1:blue)\n>\n> | a |\n> | --- |\n';
      const q = mount(quoted, quoted.indexOf('>\n> [//]'));
      key(q, 'Backspace');
      expect(q.state.doc.toString()).toBe(quoted);
      const heading = '## Head\n\n[//]: # (folio-table: bg=A1:blue)\n\n| a |\n| --- |\n';
      expect(isTableAttrGap(Text.of(heading.split('\n')), 2)).toBe(false);
      expect(isTableAttrGap(Text.of(doc.split('\n')), 2)).toBe(true);
    });
  });

  describe('the blank line between a quote and a callout under it', () => {
    const doc = '> [!NOTE]\n> Body.\n\n> [!NOTE] Second\n> More.\n';
    const blank = doc.indexOf('\n\n') + 1;
    const key = (view: EditorView, key: string) =>
      view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

    it('Backspace on it steps back instead of merging the callouts', () => {
      const view = mount(doc, blank);
      key(view, 'Backspace');
      expect(view.state.doc.toString()).toBe(doc);
      expect(view.state.selection.main.head).toBe(blank - 1);
    });

    it('Delete on it or at the end of the quote above keeps it', () => {
      const on = mount(doc, blank);
      key(on, 'Delete');
      expect(on.state.doc.toString()).toBe(doc);
      const above = mount(doc, blank - 1);
      key(above, 'Delete');
      expect(above.state.doc.toString()).toBe(doc);
    });

    it('text typed on it stands apart from both callouts', () => {
      const view = mount(doc, blank);
      const handled = view.state.facet(EditorView.inputHandler).some((h) => h(view, blank, blank, 'x', () => view.state.update({ changes: { from: blank, insert: 'x' } })));
      expect(handled).toBe(true);
      expect(view.state.doc.toString()).toBe('> [!NOTE]\n> Body.\n\nx\n\n> [!NOTE] Second\n> More.\n');
      expect(view.state.selection.main.head).toBe(blank + 2);
    });

    it('is not needed above a plain paragraph or a plain quote', () => {
      expect(isCalloutGap(Text.of('> a\n\nText'.split('\n')), 2)).toBe(false);
      expect(isCalloutGap(Text.of('> a\n\n> b'.split('\n')), 2)).toBe(false);
      expect(isCalloutGap(Text.of('Text\n\n> [!NOTE]'.split('\n')), 2)).toBe(false);
      expect(isCalloutGap(Text.of('> a\n\n> [!TIP] x'.split('\n')), 2)).toBe(true);
    });
  });

  describe('an IME composition starting on a separator', () => {
    const compose = (view: EditorView) => view.contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));

    it('gets a blank line of its own, the separator kept under it', () => {
      const view = mount('Intro:\n\n2. a\n', 7);
      compose(view);
      expect(view.state.doc.toString()).toBe('Intro:\n\n\n2. a\n');
      expect(view.state.selection.main.head).toBe(7);
    });

    it('between a quote and a callout, a blank line on both sides', () => {
      const doc = '> [!NOTE]\n> Body.\n\n> [!NOTE] Second\n';
      const blank = doc.indexOf('\n\n') + 1;
      const view = mount(doc, blank);
      compose(view);
      expect(view.state.doc.toString()).toBe('> [!NOTE]\n> Body.\n\n\n\n> [!NOTE] Second\n');
      expect(view.state.selection.main.head).toBe(blank + 1);
    });
  });
});

describe('text put on a separator by a command', () => {
  it('keeps a separator under it, like typed text', () => {
    const view = mount('Intro:\n\n2. a\n', 7);
    view.dispatch({ changes: { from: 7, insert: '**' }, selection: { anchor: 8 }, userEvent: 'input.format' });
    expect(view.state.doc.toString()).toBe('Intro:\n**\n\n2. a\n');
    expect(view.state.selection.main.head).toBe(8);
  });

  it('leaves a collaborator\'s text (no user event) exactly as it came', () => {
    const view = mount('Intro:\n\n2. a\n', 0);
    view.dispatch({ changes: { from: 7, insert: 'x' } });
    expect(view.state.doc.toString()).toBe('Intro:\nx\n2. a\n');
  });
});
