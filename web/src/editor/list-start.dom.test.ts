// @vitest-environment jsdom
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { parseStart } from './list-start';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';

const views: EditorView[] = [];

function mount(doc: string): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        markdownEditorExtensions(),
        livePreview,
        livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' }),
      ],
      selection: EditorSelection.single(0),
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

describe('start number popover', () => {
  it('opens on a number click and renumbers the run from the chosen start', () => {
    const view = mount('1. a\n   - x\n2. b\n3. c\n');
    const marks = view.contentDOM.querySelectorAll<HTMLElement>('.cm-md-list-num');
    expect(marks.length).toBe(3);
    marks[1].dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));

    const input = document.querySelector<HTMLInputElement>('.folio-list-start input')!;
    expect(input.value).toBe('1');
    input.value = '5';
    document.querySelector<HTMLButtonElement>('.folio-list-start__apply')!.click();

    expect(view.state.doc.toString()).toBe('5. a\n   - x\n6. b\n7. c\n');
    expect(document.querySelector('.folio-list-start')).toBeNull();
  });

  it('accepts only whole numbers up to 9999', () => {
    expect(parseStart('7')).toBe(7);
    expect(parseStart('0')).toBe(0);
    expect(parseStart('99999')).toBe(9999);
    expect(parseStart('-1')).toBeNull();
    expect(parseStart('')).toBeNull();
  });
});
