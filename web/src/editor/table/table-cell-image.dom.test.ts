// @vitest-environment jsdom
/**
 * An image in a table cell (owner, 29.11.2026: a pasted `![collage-en](/a/…)`
 * showed a literal "!" and a link "collage-en"). The grid draws it as <img>
 * with the src resolved like the image widget's; the cell editor shows the
 * markdown, so editing around it keeps it; a range copy keeps the markdown.
 */
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { parseGfmTable, parseInlineSpans, rangeClipboardText } from './model/gfm-table';
import { livePreview, livePreviewConfig } from '../live-preview';
import { markdownEditorExtensions } from '../markdown-setup';

const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  document.body.replaceChildren();
});

function mount(doc: string): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'docs/page.md', pageId: 'P1' })],
      selection: EditorSelection.single(0),
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

describe('cell inline parsing', () => {
  it('reads `![alt](src)` and `<img>` as images, not as "!" and a link', () => {
    const [image] = parseInlineSpans('![collage-en](/a/abc/collage-en.png)');
    expect(image).toMatchObject({ type: 'image', target: '/a/abc/collage-en.png', alt: 'collage-en', from: 0, to: 36 });
    const spans = parseInlineSpans('see <img src="pic.png" alt="Pic" width="120"> here');
    expect(spans.map((s) => s.type)).toEqual(['text', 'image', 'text']);
    expect(spans[1]).toMatchObject({ target: 'pic.png', alt: 'Pic', width: '120' });
    expect(parseInlineSpans('[link](x.md)')[0].type).toBe('link');
  });

  it('a range copy keeps the image markdown', () => {
    const table = parseGfmTable('| A | B |\n| --- | --- |\n| ![x](/a/h/x.png) | y |')!;
    expect(rangeClipboardText(table, { top: 0, bottom: 0, left: 0, right: 0 })).toContain('![x](/a/h/x.png)');
  });
});

describe('the grid', () => {
  it('draws cell images as <img>, the src resolved like the image widget does', () => {
    mount('# T\n\n| A | B |\n| --- | --- |\n| ![root](/a/h/x.png) | text ![rel](pic.png) more |\n\nAfter.\n');
    const imgs = Array.from(document.querySelectorAll<HTMLImageElement>('.cm-md-table-widget img.cm-md-cell-img'));
    expect(imgs.map((img) => [img.getAttribute('src'), img.alt])).toEqual([
      ['/a/h/x.png', 'root'],
      ['/files/eng/docs/pic.png', 'rel'],
    ]);
    expect(document.querySelector('.cm-md-table-widget')!.textContent).not.toContain('!');
  });

  it('an upload placeholder (no src yet) shows its alt, not a broken image', () => {
    mount('# T\n\n| A |\n| --- |\n| ![Uploading shot.png…]() |\n');
    expect(document.querySelector('.cm-md-cell-img')).toBeNull();
    expect(document.querySelector('.cm-md-table-widget')!.textContent).toContain('Uploading shot.png…');
  });
});
