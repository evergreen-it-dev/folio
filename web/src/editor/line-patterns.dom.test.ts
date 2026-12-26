// @vitest-environment jsdom
/**
 * Editor inline patterns and cell rendering must stay linear in line/paragraph length
 * and keep rendered DOM nesting bounded.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureSyntaxTree } from '@codemirror/language';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { clearFormatCommand, formatCommand, formatting } from './format-toolbar';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

vi.setConfig({ testTimeout: 120_000 });
const FLOOR_MS = 300;
const views: EditorView[] = [];

function mount(doc: string, ...extra: Extension[]): EditorView {
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [markdownEditorExtensions(), extra] }),
    parent: document.body,
  });
  views.push(view);
  return view;
}
const live = (doc: string) => mount(doc, livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'a.md', pageId: 'P1' }));

function shortest(run: () => void): number {
  let best = Infinity;
  for (let i = 0; i < 3 && (i === 0 || best > FLOOR_MS); i++) {
    const start = performance.now();
    run();
    best = Math.min(best, performance.now() - start);
  }
  return Math.round(best);
}

function expectLikeControl(run: () => void, control: () => void): void {
  control();
  const ms = shortest(run);
  const controlMs = shortest(control);
  expect(ms, `took ${ms} ms, control ${controlMs} ms`).toBeLessThan(Math.max(FLOOR_MS, 5 * controlMs));
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

describe('editor inline patterns and cell list depth', () => {
  it('draws a deeply indented list item of a table cell with bounded list nesting', () => {
    const depthOf = (tabs: number) => {
      const view = live(`Notes\n\n| a |\n| --- |\n| x<br>${'\t'.repeat(tabs)}- item |\n`);
      const item = [...view.dom.querySelectorAll('li')].find((li) => li.textContent?.includes('item'));
      expect(item, 'the item is drawn').toBeTruthy();
      let depth = 0;
      for (let at = item!.parentElement; at; at = at.parentElement) if (at.matches('ul, ol')) depth++;
      return depth;
    };
    expect(depthOf(2)).toBe(3);
    expect(depthOf(2000)).toBeLessThanOrEqual(32);
  });

  it('parses a paragraph of short lines with [[ and backticks in linear time', () => {
    const tail = Array.from({ length: 140 }, (_, i) => '`'.repeat(i + 2)).join('x');
    const parse = (doc: string) => () => {
      const state = EditorState.create({ doc, extensions: markdownEditorExtensions() });
      ensureSyntaxTree(state, state.doc.length, 60_000);
    };
    expectLikeControl(parse('[[a`\n'.repeat(1000) + tail), parse('[[a \n'.repeat(1000) + tail));
    expectLikeControl(parse('`x` [[a\n'.repeat(1500)), parse(' x  [[a\n'.repeat(1500)));

    // A backtick inside an HTML attribute or URL on a previous line must not mask a wikilink on the next line.
    for (const doc of [
      'a <span title="`">\n[[Page]]\n`',
      'see [x](http://example.com/`a)\nthen [[Page]] and `code`',
    ]) {
      const state = EditorState.create({ doc, extensions: markdownEditorExtensions() });
      const tree = ensureSyntaxTree(state, state.doc.length, 5_000)!;
      const names: string[] = [];
      tree.iterate({ enter: (node) => { if (node.name === 'Wikilink') names.push(doc.slice(node.from, node.to)); } });
      expect(names).toEqual(['[[Page]]']);
    }
  });

  const act = (command: typeof clearFormatCommand, target: string, from: number, to: number) => () => {
    const view = mount(`word [x](${target}`, formatting);
    view.dispatch({ selection: { anchor: from, head: to } });
    command(view);
  };
  const open = '<a>'.repeat(26);
  const closed = `${'<a>'.repeat(25)})`;

  it('Clear formatting does not backtrack on unclosed link destinations and still clears valid ones with < or \\<', () => {
    expectLikeControl(act(clearFormatCommand, open, 1, 1), act(clearFormatCommand, closed, 1, 1));
    expectLikeControl(act(clearFormatCommand, '<'.repeat(5000), 1, 1), act(clearFormatCommand, 'a'.repeat(5000), 1, 1));

    for (const link of ['[x](a<b)', '[x](a\\<b)', '[x](<https://example.com/a b>)']) {
      const view = mount(link, formatting);
      view.dispatch({ selection: { anchor: 0, head: link.length } });
      clearFormatCommand(view);
      expect(view.state.doc.toString()).toBe('x');
    }
    const notALink = '[x](a\\ b)';
    const view = mount(notALink, formatting);
    view.dispatch({ selection: { anchor: 0, head: notALink.length } });
    clearFormatCommand(view);
    expect(view.state.doc.toString()).toBe(notALink);
  });

  it('Inline code does not backtrack on an unclosed angle-bracket link destination', () => {
    expectLikeControl(act(formatCommand('code'), open, 0, 4), act(formatCommand('code'), closed, 0, 4));
  });
});
