// @vitest-environment jsdom
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';
import { insertFiles, type AssetUploader } from './uploads';

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

function mount(doc: string, anchor = doc.length, head = anchor): EditorView {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      selection: { anchor, head },
      extensions: [markdownEditorExtensions(), livePreview,
        livePreviewConfig(true, { space: 'example', pagePath: 'sample.md', pageId: 'sample' })],
    }),
  });
  views.push(view);
  return view;
}

const png = (name: string) => new File(['x'], name, { type: 'image/png' });
const upload: AssetUploader = async (_space, file) => `/a/hash/${file.name}`;
/** An upload that stays pending until `release()` — lets a test act "during" the request. */
function gate() {
  let release!: () => void;
  const open = new Promise<void>((resolve) => (release = resolve));
  const slow: AssetUploader = async (_space, file) => {
    await open;
    return `/a/hash/${file.name}`;
  };
  return { slow, release };
}
const images = (view: EditorView) => view.dom.querySelectorAll('.cm-md-image img').length;

describe('the caret after an image upload', () => {
  it('moves past an image on an empty line so the picture is drawn at once', async () => {
    const view = mount('Intro\n\nOutro', 'Intro\n\n'.length);
    await insertFiles(view, [png('a.png')], view.state.selection.main.head, upload);
    expect(view.state.doc.toString()).toBe('Intro\n\n![a](/a/hash/a.png)\nOutro');
    const caret = view.state.selection.main;
    expect(caret.empty).toBe(true);
    expect(view.state.doc.sliceString(caret.head)).toBe('Outro');
    expect(images(view)).toBe(1);
  });

  it('adds an empty last line when the image ends the document', async () => {
    const view = mount('');
    await insertFiles(view, [png('a.png')], 0, upload);
    expect(view.state.doc.toString()).toBe('![a](/a/hash/a.png)\n');
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    expect(images(view)).toBe(1);
  });

  it('puts the caret after the last of several images and does not shove it in between', async () => {
    const view = mount('Intro\n\nOutro', 'Intro\n\n'.length);
    await insertFiles(view, [png('a.png'), png('b.png')], view.state.selection.main.head, upload);
    expect(view.state.doc.toString()).toBe('Intro\n\n![a](/a/hash/a.png)\n![b](/a/hash/b.png)\nOutro');
    expect(view.state.doc.sliceString(view.state.selection.main.head)).toBe('Outro');
    expect(images(view)).toBe(2);
  });

  it('ends after the last image of several at the end of the document', async () => {
    const view = mount('Intro\n\n');
    await insertFiles(view, [png('a.png'), png('b.png')], view.state.doc.length, upload);
    expect(view.state.doc.toString()).toBe('Intro\n\n![a](/a/hash/a.png)\n![b](/a/hash/b.png)\n');
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
    expect(images(view)).toBe(2);
  });

  it('leaves a caret the user moved away during the upload where it is', async () => {
    const view = mount('Intro\n\nOutro', 'Intro\n\n'.length);
    const { slow, release } = gate();
    const pending = insertFiles(view, [png('a.png')], view.state.selection.main.head, slow);
    view.dispatch({ selection: { anchor: 2 } });
    release();
    await pending;
    expect(view.state.doc.toString()).toBe('Intro\n\n![a](/a/hash/a.png)\nOutro');
    expect(view.state.selection.main.head).toBe(2);
  });

  it('leaves a range selection alone', async () => {
    const view = mount('Intro\n\nOutro', 'Intro\n\n'.length);
    const { slow, release } = gate();
    const pending = insertFiles(view, [png('a.png')], view.state.selection.main.head, slow);
    view.dispatch({ selection: { anchor: 0, head: 5 } });
    release();
    await pending;
    expect(view.state.selection.main.from).toBe(0);
    expect(view.state.selection.main.to).toBe(5);
  });

  it('keeps the caret off a line of its own when an image lands mid-paragraph', async () => {
    const view = mount('Before after', 'Before'.length);
    await insertFiles(view, [png('a.png')], view.state.selection.main.head, upload);
    expect(view.state.doc.toString()).toBe('Before\n![a](/a/hash/a.png)\n after');
    expect(view.state.selection.main.head).toBe('Before'.length);
    expect(images(view)).toBe(1);
  });

  it('does not move the caret for a failed upload or a non-image file', async () => {
    const failing = mount('Intro\n\n', 'Intro\n\n'.length);
    await insertFiles(failing, [png('a.png')], failing.state.selection.main.head, async () => {
      throw new Error('boom');
    });
    expect(failing.state.doc.toString()).toBe('Intro\n\n');
    expect(failing.state.selection.main.head).toBe('Intro\n\n'.length);

    const pdf = mount('');
    await insertFiles(pdf, [new File(['x'], 'spec.pdf', { type: 'application/pdf' })], 0, upload);
    expect(pdf.state.doc.toString()).toBe('[spec.pdf](/a/hash/spec.pdf)');
    expect(pdf.state.selection.main.head).toBe(0);
  });
});
