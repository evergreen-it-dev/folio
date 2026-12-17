// @vitest-environment jsdom
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, runScopeHandlers } from '@codemirror/view';
import { standardKeymap } from '@codemirror/commands';
import { afterEach, describe, expect, it } from 'vitest';
import { listGap } from './list-gap';
import { liveModeFacet } from './live-preview';
import { linkEditingGuard } from './link-guard';

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function mount(doc: string, anchor: number, head = anchor): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: { anchor, head },
      extensions: [liveModeFacet.of(true), listGap, linkEditingGuard, keymap.of(standardKeymap), markdown({ base: markdownLanguage })],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function key(view: EditorView, name: string): void {
  runScopeHandlers(view, new KeyboardEvent('keydown', { key: name, bubbles: true }), 'editor');
}

const TABLE = '| LTV | Value |\n|---|---|\n| CAC | Cost |';

describe('a block never loses the blank line that keeps it apart from its neighbour', () => {
  it('Backspace at the start of the paragraph under a table keeps the table', () => {
    const doc = `${TABLE}\n\nExpansion:\n\n- a\n`;
    const view = mount(doc, doc.indexOf('Expansion'));
    key(view, 'Backspace');
    expect(view.state.doc.toString()).toBe(doc);
    expect(view.state.selection.main.head).toBe(doc.indexOf('Expansion') - 1);
    key(view, 'Backspace');
    key(view, 'Delete');
    expect(view.state.doc.toString()).toBe(doc);
  });

  it('Backspace on a heading under a table never strips it into a glued line', () => {
    const doc = `${TABLE}\n\n## Title\n`;
    const view = mount(doc, doc.indexOf('Title'));
    for (let i = 0; i < 4; i++) key(view, 'Backspace');
    expect(view.state.doc.toString()).toBe(doc);
  });

  it('extra blank lines can still be removed down to one', () => {
    const doc = `${TABLE}\n\n\nText\n`;
    const view = mount(doc, doc.indexOf('Text'));
    key(view, 'Backspace');
    expect(view.state.doc.toString()).toBe(`${TABLE}\n\nText\n`);
    key(view, 'Backspace');
    key(view, 'Backspace');
    expect(view.state.doc.toString()).toBe(`${TABLE}\n\nText\n`);
  });

  it('a range delete ending at the text under a table gets its blank line back', () => {
    const doc = `${TABLE}\n\nExpansion:\n`;
    const view = mount(doc, 0);
    const from = doc.indexOf('\n\nExpansion') + 1;
    view.dispatch({ changes: { from, to: from + 1 }, userEvent: 'delete.selection' });
    expect(view.state.doc.toString()).toBe(doc);
  });

  it('text never ends up directly above ---', () => {
    const doc = 'Intro text\n\n------\n';
    const view = mount(doc, doc.indexOf('------'));
    key(view, 'Backspace');
    expect(view.state.doc.toString()).toBe(doc);
    key(view, 'Backspace');
    expect(view.state.doc.toString()).toBe(doc);
    view.dispatch({ selection: { anchor: doc.indexOf('\n\n') } });
    key(view, 'Delete');
    expect(view.state.doc.toString()).toBe(doc);
  });

  it('text directly under --- is fine: the blank lines go, and the heading marker too', () => {
    const doc = '------\n\n\n## Review\n';
    const view = mount(doc, doc.indexOf('Review'));
    key(view, 'Backspace');
    key(view, 'Backspace');
    key(view, 'Backspace');
    expect(view.state.doc.toString()).toBe('------\nReview\n');
  });
});
