// @vitest-environment jsdom
/** An edit over a selection that takes one marker of a run takes its partner too (run-guard.ts). */
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function edit(doc: string, from: number, to: number, insert: string, userEvent = 'input.type'): string {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' })],
      selection: EditorSelection.single(from, to),
    }),
    parent: document.body,
  });
  views.push(view);
  view.dispatch({ ...view.state.replaceSelection(insert), userEvent });
  return view.state.doc.toString();
}

describe('run markers stay paired', () => {
  const doc = 'Intro ==marked== and **bold** end';
  it('a selection from inside a highlight past its closer takes the opener too', () => {
    expect(edit(doc, doc.indexOf('ked'), doc.indexOf(' and') + 4, '', 'delete.backward')).toBe('Intro mar **bold** end');
  });

  it('typing over a selection that starts before an opener and stops inside', () => {
    expect(edit(doc, doc.indexOf(' and'), doc.indexOf('old'), 'X')).toBe('Intro ==marked==Xold end');
  });

  it('a badge cut into is taken whole', () => {
    const d = 'A :status[Done]{color=green} b';
    expect(edit(d, d.indexOf('Done') + 2, d.length, '', 'delete.forward')).toBe('A ');
  });

  it('a selection over whole runs, or a cut, is left as selected', () => {
    expect(edit(doc, doc.indexOf('==marked=='), doc.indexOf(' and'), 'x')).toBe('Intro x and **bold** end');
    expect(edit(doc, doc.indexOf('ked'), doc.indexOf(' and') + 4, '', 'delete.cut')).toBe('Intro ==mar **bold** end');
  });
});
