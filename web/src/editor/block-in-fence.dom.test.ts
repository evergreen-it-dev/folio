// @vitest-environment jsdom
/**
 * A block command (toolbar / block menu) run with the caret or selection inside a fenced code block or an HTML
 * block goes after it, never into it: a nested fence's own ``` closes the outer one and the rest of the page
 * turns into code. The «/» menu does not open inside a fence at all.
 */
import { CompletionContext } from '@codemirror/autocomplete';
import { afterEach, describe, expect, it } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { blockItemById, runBlockCommand } from './block-commands';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';
import { slashMenu } from './slash-menu';
import { renderMarkdownToHtml } from '../markdown/pipeline';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const views: EditorView[] = [];
function mount(doc: string, anchor: number, head = anchor): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' })],
      selection: EditorSelection.single(anchor, head),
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

const FENCE = '```js\nconst a = 1;\nconst b = 2;\n```';
const TAIL = '\n\n> [!NOTE]\n> Note body.\n\nAfter.\n';
const DOC = `# T\n\n${FENCE}${TAIL}`;
const fenceFrom = DOC.indexOf('```js');
const fenceTo = fenceFrom + FENCE.length;
const SPOTS: [string, number][] = [
  ['opening line start', fenceFrom],
  ['opening line end', fenceFrom + 5],
  ['middle line', DOC.indexOf('const a') + 4],
  ['last code line end', DOC.indexOf('const b') + 'const b = 2;'.length],
  ['closing line start', fenceTo - 3],
  ['closing line end', fenceTo],
];

function run(doc: string, id: string, anchor: number, head = anchor): string {
  const view = mount(doc, anchor, head);
  runBlockCommand(view, blockItemById(id)!);
  return view.state.doc.toString();
}

/** Reading text with the markup of the later blocks: nothing of the page may turn into code. */
function readingText(md: string): string {
  return renderMarkdownToHtml(md, { space: 'eng', pagePath: 'a.md' }).replace(/<pre[\s\S]*?<\/pre>/g, ' ').replace(/<[^>]+>/g, ' ');
}

describe('a block command with the caret inside a fenced block', () => {
  for (const id of ['mermaid', 'code', 'note', 'table', 'divider', 'pagetree']) {
    for (const [name, pos] of SPOTS) {
      it(`${id} at the ${name}: the fence stays whole and the block follows it`, () => {
        const out = run(DOC, id, pos);
        expect(out.startsWith(`# T\n\n${FENCE}\n\n`)).toBe(true);
        expect(out.endsWith(TAIL.trimStart().length ? TAIL.slice(TAIL.indexOf('> [!NOTE]')) : TAIL)).toBe(true);
        // The fence is closed exactly once before the new block, and the rest of the page still renders as markup.
        const text = readingText(out);
        expect(text).toContain('After.');
        if (id !== 'note') expect(text).toContain('Note body.');
        expect(text).not.toMatch(/\[!NOTE/);
      });
    }
  }

  it('a selection from inside the fence to its end goes after the fence, text kept', () => {
    const out = run(DOC, 'mermaid', DOC.indexOf('const a'), fenceTo);
    expect(out.startsWith(`# T\n\n${FENCE}\n\n\`\`\`mermaid`)).toBe(true);
  });

  it('a selection from inside the fence into the text after it goes after that text', () => {
    const out = run(DOC, 'code', DOC.indexOf('const a'), DOC.indexOf('Note body') + 4);
    expect(out).toContain(`${FENCE}\n\n> [!NOTE]\n> Note body.`);
    expect(out.indexOf('> Note body.\n\n```')).toBeGreaterThan(0);
  });

  it('an unclosed fence takes the block after the last line', () => {
    const doc = '# T\n\n```js\nconst a = 1;';
    const out = run(doc, 'code', doc.indexOf('const'));
    expect(out.startsWith(`${doc}\n\n`)).toBe(true);
  });

  it('a fence inside a callout: the block goes after the whole callout', () => {
    const doc = '> [!NOTE]\n> ```js\n> x = 1\n> ```\n> tail\n\nAfter.\n';
    const out = run(doc, 'mermaid', doc.indexOf('x = 1'));
    expect(out.startsWith('> [!NOTE]\n> ```js\n> x = 1\n> ```\n> tail\n\n```mermaid')).toBe(true);
  });

  it('an HTML block: the block goes after it', () => {
    const doc = '# T\n\n<details>\n<summary>More</summary>\n</details>\n\nAfter.\n';
    const out = run(doc, 'mermaid', doc.indexOf('<summary>') + 3);
    expect(out.startsWith('# T\n\n<details>\n<summary>More</summary>\n</details>\n\n```mermaid')).toBe(true);
  });

  it('outside a fence the command is unchanged', () => {
    const out = run(DOC, 'divider', DOC.indexOf('After') + 2);
    expect(out).toContain('After.');
    expect(out.startsWith(`# T\n\n${FENCE}${TAIL.slice(0, 4)}`)).toBe(true);
  });
});

describe('the «/» menu', () => {
  const menu = (doc: string, pos: number) => slashMenu(new CompletionContext(EditorState.create({ doc, extensions: [markdownEditorExtensions()] }), pos, false));

  it('does not open inside a fence', () => {
    const doc = '```js\n/\n```\n';
    expect(menu(doc, doc.indexOf('/') + 1)).toBeNull();
  });
  it('still opens on a blank line after it', () => {
    const doc = '```js\nx\n```\n\n/';
    expect(menu(doc, doc.length)).not.toBeNull();
  });
});
