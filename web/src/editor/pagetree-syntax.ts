/**
 * The `::pagetree{depth=N}` line for the editor's markdown parser: a node,
 * `PagetreeDirective`, covering the whole line.
 *
 * It is the only child of the Paragraph the line makes (holding the inline nodes
 * the paragraph would have had), not a replacement for it. The editor finds the directive by walking to a Paragraph
 * (live-decorations.ts `collectPagetree`); a bare block node in the Paragraph's
 * place makes that walk skip the line, and the widget vanishes.
 *
 * The rule is the one live-decorations.ts has always applied to a Paragraph: the
 * directive is the WHOLE paragraph (one line, nothing glued to it before or
 * after, no indentation beyond the block's own), and the line itself is
 * `parsePagetreeLine`'s (shared/pagetreeLine.ts). It is a leaf-block parser, so
 * a line that merely starts with `::pagetree` and is followed by text stays an
 * ordinary paragraph, as it always did. It appears at the top level and in a
 * quote; whether that quote is a callout, and so whether to draw it, is the
 * consumer's call.
 */
import type { MarkdownConfig } from '@lezer/markdown';
import { parsePagetreeLine } from '@shared/pagetreeLine';

/**
 * How far the first line of the block being started is indented past its container's own start. A leaf parser is
 * not handed the line (BlockContext.line is private), but every eager block parser is, and they all run on a
 * line before a paragraph is begun on it: this one only looks, and answers `false`.
 */
/** Containers whose paragraphs the editor has ever turned into a directive. */
const STANDS_IN = new Set(['Document', 'Blockquote']);

const indentOfNewBlock = new WeakMap<object, number>();

export const FolioPagetree: MarkdownConfig = {
  defineNodes: [{ name: 'PagetreeDirective' }],
  parseBlock: [
    {
      name: 'PagetreeDirective',
      parse(cx, line) {
        indentOfNewBlock.set(cx, line.indent - line.baseIndent);
        return false;
      },
      leaf(cx, leaf) {
        // Cheap test on the first line; the whole paragraph is judged when it ends.
        if (!leaf.content.startsWith('::pagetree')) return null;
        // The top level and a quote (a callout body) only: in a list item the line stays text, as live-decorations.ts has it.
        if (!STANDS_IN.has(cx.parentType().name)) return null;
        // Indented relative to the block's own start: not the directive (live-decorations.ts has never drawn one).
        if (indentOfNewBlock.get(cx) !== 0) return null;
        return {
          nextLine: () => false,
          finish(cx2, leaf2) {
            const text = leaf2.content.trimEnd();
            // One line: the attribute pattern of parsePagetreeLine runs across a line break, a directive does not.
            if (text.includes('\n')) return false;
            if (!parsePagetreeLine(text)) return false;
            const end = leaf2.start + text.length;
            // The paragraph's own inline parse goes inside the directive, so whatever the tree held under this
            // Paragraph before (`::pagetree{depth=2 *a*}` has an Emphasis) is still there.
            const inline = cx2.parser.parseInline(leaf2.content, leaf2.start);
            cx2.addLeafElement(
              leaf2,
              cx2.elt('Paragraph', leaf2.start, leaf2.start + leaf2.content.length, [cx2.elt('PagetreeDirective', leaf2.start, end, inline)]),
            );
            return true;
          },
        };
      },
    },
  ],
};
