// @vitest-environment jsdom
/** What Live edit does with text another person wrote: it opens, and a caret move costs what the length of the page allows. */
import { afterEach, describe, expect, it } from 'vitest';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

let view: EditorView | undefined;
afterEach(() => view?.destroy());

function live(doc: string): EditorView {
  view?.destroy();
  view = new EditorView({
    state: EditorState.create({ doc, extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' })] }),
    parent: document.body,
  });
  return view;
}

describe('Live edit of a page with unusual text', () => {
  it.each([
    ['badge colour', ':status[Done]{color=constructor}'],
    ['callout type', '> [!constructor] Title\n> inside'],
    ['highlight colour in a table', '| a |\n| --- |\n| ==words=={.constructor} |'],
  ])('opens with an inherited name as a %s', (_what, text) => {
    expect(live(`zebra\n\n${text}\n`).dom.textContent).toContain('zebra');
  });

  it('moves the caret at once in a page with many <details> closed inside a list item', () => {
    // Reading mode pairs these tags; the scan for top-level blocks finds no closing one.
    const caret = (tag: string) => {
      const editor = live(`Notes\n\n${`<${tag}>\n\n- </${tag}>\n\n`.repeat(3000)}`);
      ensureSyntaxTree(editor.state, editor.state.doc.length, 60_000);
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        editor.dispatch({ selection: { anchor: 1 + (i % 2) } });
        best = Math.min(best, performance.now() - start);
      }
      return Math.round(best);
    };
    caret('section'); // compiled and warm before anything is timed
    const ms = caret('details');
    const control = caret('section');
    expect(ms, `took ${ms} ms, a control of the same length ${control} ms`).toBeLessThan(Math.max(300, 5 * control));
  }, 120_000);
});
