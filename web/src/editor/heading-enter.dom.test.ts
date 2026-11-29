// @vitest-environment jsdom
/**
 * Enter at the start of a heading's text (right after the folded `## ` marker)
 * opens a line above and keeps the heading a heading.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';

const views: EditorView[] = [];

function mount(doc: string, pos: number, live = true): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        markdownEditorExtensions(),
        livePreview,
        livePreviewConfig(live, { space: 'eng', pagePath: 'a.md', pageId: 'P1' }),
      ],
      selection: EditorSelection.single(pos),
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function pressEnter(view: EditorView) {
  view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

describe('Enter at the start of a heading', () => {
  for (const marker of ['#', '##', '###']) {
    it(`${marker}: opens a line above, heading intact, caret at the text start`, () => {
      const doc = `Intro paragraph\n\n${marker} Sprint goals`;
      const at = doc.indexOf('Sprint');
      const view = mount(doc, at);

      pressEnter(view);

      expect(view.state.doc.toString()).toBe(`Intro paragraph\n\n\n${marker} Sprint goals`);
      expect(view.state.selection.main.head).toBe(view.state.doc.toString().indexOf('Sprint'));
    });
  }

  it('caret at the very line start (before the marker) also opens a line above', () => {
    const doc = 'Intro\n## Sprint goals';
    const view = mount(doc, doc.indexOf('##'));

    pressEnter(view);

    expect(view.state.doc.toString()).toBe('Intro\n\n## Sprint goals');
    expect(view.state.selection.main.head).toBe(view.state.doc.toString().indexOf('Sprint'));
  });

  it('caret in the middle of the heading still splits it', () => {
    const doc = '## Sprint goals';
    const view = mount(doc, doc.indexOf('goals'));

    pressEnter(view);

    expect(view.state.doc.toString()).toBe('## Sprint \ngoals');
  });

  it('caret at the end of the heading still adds a line below', () => {
    const doc = '## Sprint goals';
    const view = mount(doc, doc.length);

    pressEnter(view);

    expect(view.state.doc.toString()).toBe('## Sprint goals\n');
  });

  it('an empty heading is left to the default behaviour', () => {
    const doc = '## ';
    const view = mount(doc, doc.length);

    pressEnter(view);

    expect(view.state.doc.lines).toBe(2);
    expect(view.state.doc.line(1).text).toBe('## ');
  });

  it('source mode is unchanged', () => {
    const doc = '## Sprint goals';
    const view = mount(doc, doc.indexOf('Sprint'), false);

    pressEnter(view);

    expect(view.state.doc.toString()).toBe('## \nSprint goals');
  });
});
