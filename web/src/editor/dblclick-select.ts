/**
 * Double-click on an address selects the whole address.
 *
 * The browser's word selection stops at `@`, `.` and `/`, so a double-click on
 * `helpdesk@varus.ua` picked "varus". In the markdown tree an e-mail, a bare
 * URL and an `<autolink>` are one `URL` node, and a `[label](url)` link has its
 * label between the first two link marks — those are the ranges selected.
 * Everything else (ordinary words, wiki-links, which are not in the tree, and
 * table cells, which are widgets with their own input) keeps the default.
 */
import { syntaxTree } from '@codemirror/language';
import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { computeOfmSpecs } from './ofm-live';

/** The range a double-click at `pos` should select, or null for the default word selection. */
export function doubleClickRange(view: EditorView, pos: number): { from: number; to: number } | null {
  const tree = syntaxTree(view.state);
  // `[[Note]]` / `[[Note|alias]]`: the text the reading view shows (the alias
  // if there is one). Lezer reads these as shortcut-reference links, so they
  // are answered before the generic link rule below.
  const line = view.state.doc.lineAt(pos);
  const ofm = computeOfmSpecs({ doc: view.state.doc, tree, ranges: [{ from: line.from, to: line.to }] });
  for (const spec of ofm.specs) {
    if (spec.kind === 'mark' && spec.cls.startsWith('cm-md-wikilink') && spec.from <= pos && pos <= spec.to) {
      return { from: spec.from, to: spec.to };
    }
  }
  if (ofm.wikilinks.some((span) => span.from <= pos && pos <= span.to)) return null;
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name === 'Image') return null;
      if (node.name === 'Link') {
        // Inside the label only; the destination part is an address of its own below.
        const marks = node.getChildren('LinkMark');
        const open = marks[0];
        const close = marks[1];
        if (open && close && pos >= open.to && pos <= close.from) {
          return open.to < close.from ? { from: open.to, to: close.from } : null;
        }
        continue;
      }
      if (node.name === 'URL' && node.parent?.name !== 'Link') return { from: node.from, to: node.to };
    }
  }
  return null;
}

export const doubleClickSelectsAddress = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.detail !== 2 || event.button !== 0 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) {
      return false;
    }
    const target = event.target as HTMLElement | null;
    // Cells are an input of their own; a widget is not text.
    if (target?.closest?.('.cm-md-table-widget, input, textarea, [contenteditable="true"]:not(.cm-content)')) {
      return false;
    }
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos === null) return false;
    const range = doubleClickRange(view, pos);
    if (!range) return false;
    event.preventDefault();
    view.dispatch({ selection: EditorSelection.single(range.from, range.to), userEvent: 'select.pointer' });
    return true;
  },
});
