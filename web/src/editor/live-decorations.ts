/**
 * Pure core of the live-preview mode: turns a markdown syntax tree snapshot into
 * a flat list of decoration *specs*. Nothing here touches the DOM or CodeMirror's
 * view layer, which keeps it unit-testable in plain node.
 *
 * The view layer (live-preview.ts) maps these specs onto real Decorations.
 */
import type { SyntaxNode, SyntaxNodeRef, Tree } from '@lezer/common';
import { CALLOUT_KINDS, calloutKind, matchCalloutLine, type CalloutColor, type CalloutFold, type CalloutKind } from '@shared/ofm/callout';
import { scanMdxBlocks } from '@shared/mdx';
import { parseStatusAt, type StatusColor } from '@shared/status';
import { parseHighlightAttr } from '@shared/highlightAttr';
import { resolvePaletteToken } from '@shared/palette';
import { PAGETREE_DEFAULT_DEPTH, PAGETREE_MIN_DEPTH, PAGETREE_MAX_DEPTH, parsePagetreeLine } from '@shared/pagetreeLine';
import { isTableAttrLine } from '../markdown/tableSyntax';
import { computeOfmSpecs, ofmOwns } from './ofm-live';

/** Minimal slice of `@codemirror/state`'s Text that the computation needs. */
export interface DocLine {
  readonly from: number;
  readonly to: number;
  readonly number: number;
  readonly text: string;
}
export interface DocText {
  readonly length: number;
  readonly lines: number;
  sliceString(from: number, to?: number): string;
  lineAt(pos: number): DocLine;
  line(n: number): DocLine;
}

export interface Span {
  readonly from: number;
  readonly to: number;
}

/**
 * The five looks a callout can have (GitHub's alerts): `shared/ofm/callout.ts`
 * folds every Obsidian type (`info`, `faq`, `danger`, a custom one ...) onto one
 * of them. Kept under the old names for the code that draws and styles them.
 */
export const CALLOUT_TYPES = CALLOUT_KINDS;
export type CalloutType = CalloutKind;

/**
 * Inline-level specs. Anything that REPLACES text (`hide`, `bullet`, `task`,
 * `callout`, `status`) never covers a line break; a `mark` only styles, and
 * may (a block comment or a display formula spans lines).
 */
export type InlineSpec =
  /** Marker text folded away (replaced with nothing). */
  | { kind: 'hide'; from: number; to: number }
  /** Styling only, text stays visible. May span lines. */
  | { kind: 'mark'; from: number; to: number; cls: string }
  /** Whole-line styling; `pos` is always a line start. `style` is an inline style (list depth variable). */
  | { kind: 'line'; pos: number; cls: string; style?: string }
  /**
   * A bullet list marker (`-`, `*`, `+`, plus the indentation before it and the
   * spaces after it) replaced by a depth-dependent glyph: • / ◦ / ▪, cycling.
   * `level` is 0-based nesting depth.
   */
  | { kind: 'bullet'; from: number; to: number; level: number }
  /** `[ ]` / `[x]` replaced by a real checkbox. */
  | { kind: 'task'; from: number; to: number; checked: boolean }
  /**
   * `[!info]-` (the marker and its fold sign) replaced by the callout's icon,
   * its name when it has no title of its own, and a fold chevron — the way
   * reading mode heads it. `type` is the KIND (the look), `rawType` what the
   * author wrote, lowercased.
   */
  | {
      kind: 'callout';
      from: number;
      to: number;
      type: CalloutType;
      rawType: string;
      fold: CalloutFold | null;
      hasTitle: boolean;
      /** The custom icon from the marker's metadata (`[!note|🚀]`), or null. */
      emoji: string | null;
    }
  /** `:status[Text]{color=green}` replaced by its badge (status-widget.ts). `label` is unescaped. */
  | { kind: 'status'; from: number; to: number; label: string; color: StatusColor };

/**
 * Set on a block that sits in the body of a top-level callout or toggle: its
 * source is already stripped of the `> ` prefix, which is written back on
 * every line, and the slot wears the callout's line classes.
 */
export interface Quoted {
  prefix?: string;
  frame?: string;
}

/** Block-level specs — these affect vertical layout and must come from a StateField. */
export type BlockSpec =
  | ({ kind: 'mermaid'; from: number; to: number; code: string } & Quoted)
  | ({ kind: 'image'; from: number; to: number; alt: string; src: string; width?: string } & Quoted)
  | {
      kind: 'table';
      from: number;
      to: number;
      /** The table's markdown with any blockquote prefix already stripped. */
      source: string;
      /** The `> ` every line of a table inside a callout carries (absent at top level). */
      prefix?: string;
      /** Callout line classes the grid's slot wears so the frame continues around it (absent at top level). */
      frame?: string;
    }
  | { kind: 'html'; from: number; to: number; html: string }
  /** An `.mdx` page's `import`/`export` lines (`esm`) or one JSX component (`jsx`), folded into a compact block (mdx-widget.tsx). */
  | { kind: 'mdx'; from: number; to: number; mdxKind: 'esm' | 'jsx'; source: string }
  | ({ kind: 'pagetree'; from: number; to: number; depth: number } & Quoted)
  /** Obsidian Bases: a ```base fence shown as its view (base-widget.tsx). */
  | ({ kind: 'base'; from: number; to: number; code: string } & Quoted)
  /** `<details>` spread over several blocks, collapsed into one disclosure widget. */
  | ({ kind: 'details' } & DetailsBlock);

export interface ComputeOptions {
  doc: DocText;
  tree: Tree;
  /** Current selection ranges; a node the selection touches keeps its source visible. */
  selection: readonly Span[];
  /** Ranges to scan — the visible ranges for inline specs, the whole doc for blocks. */
  ranges: readonly Span[];
  /** When false only styling is emitted (source mode): no folding, no widgets. */
  live: boolean;
  /** The page is an `.mdx` file: its ESM lines and JSX components fold into blocks. */
  mdx?: boolean;
}

/** True when any selection range overlaps or abuts [from, to]. */
export function touches(selection: readonly Span[], from: number, to: number): boolean {
  for (const range of selection) if (range.from <= to && range.to >= from) return true;
  return false;
}

/**
 * Whether the selection opens a block widget's markdown: a caret on or inside
 * it, or a selection that lies entirely within it. A selection that only
 * crosses the block or covers it whole (a drag from the paragraph above, a
 * shift-click, Cmd+A) keeps the widget — it is drawn as selected instead
 * (selection-tint.ts). Flipping a table to its pipes, `| --- |` and
 * `[//]: # (folio-table: …)` line mid-drag was the owner's 29.11 report.
 */
export function revealsBlock(selection: readonly Span[], from: number, to: number): boolean {
  for (const range of selection) {
    if (range.from < from || range.to > to) continue;
    if (range.from === range.to || range.from > from || range.to < to) return true;
  }
  return false;
}

const HEADING = /^(ATX|Setext)Heading([1-6])$/;

/** Node names we descend into while looking for block constructs. */
const BLOCK_CONTAINERS = new Set([
  'Document',
  'Paragraph',
  'Blockquote',
  'BulletList',
  'OrderedList',
  'ListItem',
  'Task',
]);

/** How many lists enclose `list` (itself included): 1 for a top-level list. */
function listDepth(list: SyntaxNode): number {
  let depth = 0;
  for (let node: SyntaxNode | null = list; node; node = node.parent) {
    if (node.name === 'BulletList' || node.name === 'OrderedList') depth++;
  }
  return depth;
}

function childrenNamed(node: SyntaxNode, name: string): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === name) out.push(child);
  }
  return out;
}

/**
 * Inline decorations: marker folding, syntax-mark styling and per-line classes.
 * Scans only `ranges` (the viewport) so large documents stay cheap.
 */
/**
 * Inline HTML this editor renders rather than shows as source. Underline is
 * `++text++` now (an `Underline` node, below) and the toolbar no longer writes
 * `<ins>`, but pages written before that — and Confluence/Google imports —
 * still hold `<ins>`/`<u>` pairs, and `<mark>` is the old highlight. They are
 * folded like markers and their content styled, even when a pair crosses a
 * `**` pair (`<ins>**x</ins>**`): the pairing below works off the flat tag
 * list, not off the tree, so crossing costs nothing here.
 */
const INLINE_HTML: Record<string, string> = {
  ins: 'cm-md-ins',
  u: 'cm-md-ins',
  mark: 'cm-md-mark',
};

export interface HtmlTagRef {
  from: number;
  to: number;
  name: string;
  closing: boolean;
}

const HTML_TAG = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\s*>$/;

export function readHtmlTag(text: string, from: number, to: number): HtmlTagRef | null {
  const match = HTML_TAG.exec(text);
  if (!match) return null;
  const name = match[2].toLowerCase();
  if (!(name in INLINE_HTML)) return null;
  return { from, to, name, closing: match[1] === '/' };
}

export function computeInlineSpecs({ doc, tree, selection, ranges, live }: ComputeOptions): InlineSpec[] {
  const specs: InlineSpec[] = [];
  // Obsidian constructs (comments, wikilinks, tags, formulas, block ids) come
  // from the shared scanner, once per call and not once per visible range:
  // their pairing is decided by the whole document (ofm-live.ts).
  const ofm = computeOfmSpecs({ doc, tree, ranges, live });
  // Markdown nodes that belong to an OFM token: the `[Note]` Lezer finds inside
  // `[[Note]]`, and any marker inside a comment or a formula, whose text must
  // stay exactly as typed whatever the Markdown tree makes of its `*` and `_`.
  const verbatim = (node: SyntaxNodeRef) => ofmOwns(ofm, node.from, node.to);
  // Collected during the walk, paired afterwards: an opening tag and its match
  // are siblings in the tree, not parent and child.
  const htmlTags: HtmlTagRef[] = [];
  // Callouts found so far in this pass. A Blockquote is always entered before
  // the QuoteMarks and the `[!NOTE]` Link inside it, so by the time those are
  // visited the enclosing callout (if any) is already known.
  const callouts: Callout[] = [];
  const calloutAt = (from: number, to: number): Callout | null => {
    for (const callout of callouts) if (callout.from <= from && to <= callout.to) return callout;
    return null;
  };
  // A node straddling two visible ranges is visited twice; keys keep the set clean.
  const seen = new Set<string>();
  const add = (key: string, spec: InlineSpec) => {
    if (seen.has(key)) return;
    seen.add(key);
    specs.push(spec);
  };

  const addLine = (pos: number, cls: string, style?: string) =>
    add(`l${pos}:${cls}:${style ?? ''}`, style === undefined ? { kind: 'line', pos, cls } : { kind: 'line', pos, cls, style });
  const addMark = (from: number, to: number, cls: string) =>
    add(`m${from}-${to}:${cls}`, { kind: 'mark', from, to, cls });
  const hide = (from: number, to: number) => {
    // CodeMirror forbids plugin-provided replacements that swallow a line break
    // (a link destination split over two lines can produce one), so drop those.
    if (to <= from || to > doc.lineAt(from).to) return;
    add(`h${from}-${to}`, { kind: 'hide', from, to });
  };
  /**
   * Live mode is visually stable: moving the caret never expands storage
   * markers and therefore never shifts the text under the pointer. Authors who
   * need to edit Markdown syntax explicitly have the Source mode.
   */
  const foldMarker = (node: SyntaxNodeRef, owner: SyntaxNode | null) => {
    if (!live || !owner) return;
    hide(node.from, node.to);
  };

  /**
   * Live-mode look of a list item's marker, matching reading mode: bullets turn
   * into • / ◦ / ▪ by depth, a task item drops its marker (the checkbox is the
   * marker), an ordered number stays real, editable text but is given a fixed
   * minimum width so wrapped lines hang under the item's text. The indentation
   * before the marker is folded away — the line's padding (`.cm-md-li`) draws
   * the nesting instead. Nothing else about the caret changes: like every other
   * marker, these folds do not depend on where the selection is.
   */
  const foldListMarker = (mark: SyntaxNode) => {
    const item = mark.parent;
    const list = item?.parent;
    if (!item || !list) return;
    const line = doc.lineAt(mark.from);
    // Only a marker that opens its line: `> - x` or `- - x` keep their source.
    const lead = mark.from === line.from || /^[ \t]*$/.test(doc.sliceString(line.from, mark.from));
    const first = lead ? line.from : mark.from;
    // Spaces after the marker belong to it, so the glyph box and the text edge
    // line up; more than four spaces is an indented code block, not padding.
    let end = mark.to;
    while (end < line.to && /[ \t]/.test(doc.sliceString(end, end + 1))) end++;
    if (end - mark.to > 4) end = mark.to + 1;
    const isTask = mark.nextSibling?.name === 'Task' && mark.nextSibling.firstChild?.name === 'TaskMarker';
    if (isTask) {
      hide(first, end);
    } else if (list.name === 'BulletList') {
      if (end > first) add(`b${first}`, { kind: 'bullet', from: first, to: end, level: listDepth(list) - 1 });
    } else {
      hide(first, mark.from);
      addMark(mark.from, end, 'cm-md-list-num');
    }
  };

  /**
   * Indentation per nesting level plus a hanging indent: the item's first line
   * gets `padding-left: depth * 1.5em` and a negative `text-indent`, its
   * paragraph's later lines the same padding without the indent. Depth comes
   * from the syntax tree (how many lists enclose the item), never from the
   * spaces typed in front of it.
   */
  const decorateListItem = (item: SyntaxNode, range: Span) => {
    const depth = item.parent ? listDepth(item.parent) : 0;
    if (depth === 0) return;
    const style = `--cm-li-depth:${depth}`;
    const firstLine = doc.lineAt(item.from);
    const lead = /^[ \t]*$/.test(doc.sliceString(firstLine.from, item.from));
    // A list inside a quote or sharing its line with another marker keeps the
    // quote's own indentation rules.
    if (!lead) return;
    addLine(firstLine.from, 'cm-md-li', style);
    for (let child = item.firstChild; child; child = child.nextSibling) {
      if (child.name !== 'Paragraph' && child.name !== 'Task') continue;
      const from = doc.lineAt(Math.max(child.from, range.from)).number;
      const to = doc.lineAt(Math.min(child.to, range.to)).number;
      for (let n = from; n <= to; n++) {
        const line = doc.line(n);
        if (line.from === firstLine.from) continue;
        const indent = /^[ \t]*/.exec(line.text)?.[0].length ?? 0;
        addLine(line.from, 'cm-md-li-cont', style);
        hide(line.from, line.from + indent);
      }
    }
  };

  for (const range of ranges) {
    tree.iterate({
      from: range.from,
      to: range.to,
      enter: (node) => {
        const name = node.name;

        const heading = HEADING.exec(name);
        if (heading) {
          addLine(doc.lineAt(node.from).from, `cm-md-h${heading[2]}`);
          return true;
        }

        switch (name) {
          case 'HeaderMark': {
            addMark(node.from, node.to, 'cm-md-marker');
            const owner = node.node.parent;
            // Setext underlines are a line of their own — folding them would leave a
            // blank line behind, so only ATX `#` prefixes/suffixes are folded.
            if (!live || !owner || !owner.name.startsWith('ATXHeading')) return false;
            if (node.from === owner.from) {
              let end = node.to;
              while (end < owner.to && doc.sliceString(end, end + 1) === ' ') end++;
              hide(node.from, end);
            } else {
              let start = node.from;
              while (start > owner.from && doc.sliceString(start - 1, start) === ' ') start--;
              hide(start, node.to);
            }
            return false;
          }

          // `\.` `\*` `\#`: a backslash escape is a marker like `**`, its
          // backslash folds in live mode and the punctuation stays as text.
          case 'Escape':
            if (verbatim(node)) return false;
            if (live && node.to - node.from === 2 && doc.sliceString(node.from, node.from + 1) === '\\') hide(node.from, node.from + 1);
            return false;

          case 'EmphasisMark':
          case 'StrikethroughMark':
          case 'HighlightMark':
          case 'UnderlineMark':
            if (verbatim(node)) return false;
            addMark(node.from, node.to, 'cm-md-marker');
            foldMarker(node, node.node.parent);
            return false;

          // `==text==` / `==text=={.green}` (highlight-syntax.ts): the text
          // between the marks gets the highlight class, coloured when a
          // `HighlightAttr` sibling sits flush against the node's end.
          case 'Highlight': {
            if (verbatim(node)) return false;
            const marks = childrenNamed(node.node, 'HighlightMark');
            if (marks.length >= 2 && marks[1].from > marks[0].to) {
              const next = node.node.nextSibling;
              const attr = next?.name === 'HighlightAttr' && next.from === node.to ? next : null;
              const token = attr ? parseHighlightAttr(doc.sliceString(attr.from, attr.to))?.name : undefined;
              const canonical = resolvePaletteToken(token);
              const cls = canonical ? `cm-md-mark cm-md-mark--${canonical}` : 'cm-md-mark';
              addMark(marks[0].to, marks[1].from, cls);
            }
            return true;
          }

          // `++text++` (underline-syntax.ts): the text between the marks is
          // underlined; the marks fold like `**`/`~~` (the `UnderlineMark` case).
          case 'Underline': {
            if (verbatim(node)) return false;
            const marks = childrenNamed(node.node, 'UnderlineMark');
            if (marks.length >= 2 && marks[1].from > marks[0].to) addMark(marks[0].to, marks[1].from, 'cm-md-ins');
            return true;
          }

          // `:status[Text]{color=green}` (status-syntax.ts): a badge widget in
          // live mode, the raw source (dimmed) in source mode.
          case 'StatusTag': {
            if (verbatim(node)) return false;
            const tag = parseStatusAt(doc.sliceString(node.from, node.to));
            if (!tag || tag.length !== node.to - node.from) return false;
            if (live) add(`s${node.from}`, { kind: 'status', from: node.from, to: node.to, label: tag.label, color: tag.color });
            else addMark(node.from, node.to, 'cm-md-status-src');
            return false;
          }

          case 'HighlightAttr': {
            if (verbatim(node)) return false;
            addMark(node.from, node.to, 'cm-md-marker');
            const prev = node.node.prevSibling;
            if (live && prev?.name === 'Highlight' && prev.to === node.from) hide(node.from, node.to);
            return false;
          }

          case 'CodeMark': {
            const owner = node.node.parent;
            if (owner?.name !== 'InlineCode') return false; // fence markers stay visible
            addMark(node.from, node.to, 'cm-md-marker');
            foldMarker(node, owner);
            return false;
          }

          case 'Blockquote': {
            const callout = readCallout(doc, node.node);
            if (!callout) return true;
            callouts.push(callout);
            // Frame, tint and radius are drawn per line — the whole quote is one
            // box only as far as the CSS makes consecutive lines look like one.
            const firstLine = doc.lineAt(callout.from).number;
            const lastLine = doc.lineAt(callout.to).number;
            const from = doc.lineAt(Math.max(callout.from, range.from)).number;
            const to = doc.lineAt(Math.min(callout.to, range.to)).number;
            for (let n = from; n <= to; n++) {
              const pos = doc.line(n).from;
              addLine(pos, `cm-md-callout cm-md-callout-${callout.rawType === 'toggle' ? 'toggle' : callout.type}`);
              if (callout.color && callout.rawType !== 'toggle') addLine(pos, `cm-md-callout-c-${callout.color}`);
              if (n === firstLine) addLine(pos, 'cm-md-callout-first');
              if (n === lastLine) addLine(pos, 'cm-md-callout-last');
            }
            // The title is ordinary text after the label; it is only dressed
            // (source mode too, where there is no label to dress).
            if (callout.titleFrom >= 0) addMark(callout.titleFrom, callout.titleTo, 'cm-md-callout-title');
            if (live && hidesLabel(doc, selection, callout)) {
              // An empty title with the caret in it: no default label while the title is being typed (callout-title.ts).
              hide(callout.markerFrom, callout.markerTo);
            } else if (live) {
              add(`c${callout.markerFrom}`, {
                kind: 'callout',
                from: callout.markerFrom,
                to: callout.markerTo,
                type: callout.type,
                rawType: callout.rawType,
                fold: callout.fold,
                hasTitle: callout.titleFrom >= 0,
                emoji: callout.emoji,
              });
            }
            return true;
          }

          case 'Link': {
            // `[!NOTE]` parses as a shortcut-reference link. Inside a callout
            // that range belongs to the label widget, not to link styling —
            // and two replacements over one range is asking for it.
            const owner = calloutAt(node.from, node.to);
            if (owner && node.from === owner.markerFrom) return false;
            // `[[Note]]` parses as the shortcut-reference link `[Note]`; it is
            // a wikilink (ofm-live.ts), drawn without folding its brackets.
            if (verbatim(node)) return false;
            // The marker of a callout NESTED in another quote (`> > [!tip]`): the live frame is drawn for top-level
            // callouts only, so it stays as typed (dimmed) instead of losing its brackets to the generic link rule.
            if (isNestedCalloutMarker(doc, node.node)) {
              addMark(node.from, node.to, 'cm-md-marker');
              return false;
            }
            const marks = childrenNamed(node.node, 'LinkMark');
            if (marks.length < 2) return true;
            const labelFrom = marks[0].to;
            const labelTo = marks[1].from;
            if (labelTo <= labelFrom) return true; // empty label — keep the source
            addMark(labelFrom, labelTo, 'cm-md-link');
            if (live) {
              hide(node.from, labelFrom);
              hide(labelTo, node.to);
            }
            return true;
          }

          case 'URL': {
            // GFM autolink: a bare `https://…` with no `[label](url)` markup
            // around it. As a child of Link it's the destination inside
            // `(...)`, already styled and folded by the `Link` case above —
            // only style it here when it stands on its own in the text.
            if (node.node.parent?.name === 'Link') return false;
            addMark(node.from, node.to, 'cm-md-link');
            return false;
          }

          case 'QuoteMark': {
            const owner = calloutAt(node.from, node.to);
            // A callout draws its own frame; the plain-quote rule would fight it.
            if (!owner) addLine(doc.lineAt(node.from).from, 'cm-md-quote');
            addMark(node.from, node.to, 'cm-md-quote-mark');
            // Inside a callout the `>` prefixes are pure syntax — folded away like
            // every other marker, and back the moment the caret enters the block.
            if (live && owner) {
              const lineEnd = doc.lineAt(node.from).to;
              const gap = node.to < lineEnd && doc.sliceString(node.to, node.to + 1) === ' ';
              hide(node.from, gap ? node.to + 1 : node.to);
            }
            return false;
          }

          case 'ListMark':
            addMark(node.from, node.to, 'cm-md-list-mark');
            if (live) foldListMarker(node.node);
            return false;

          case 'ListItem':
            if (live) decorateListItem(node.node, range);
            return true;

          case 'TaskMarker': {
            if (!live) return false;
            const marker = doc.sliceString(node.from, node.to);
            add(`t${node.from}`, { kind: 'task', from: node.from, to: node.to, checked: marker[1] !== ' ' });
            return false;
          }

          case 'HTMLTag': {
            if (verbatim(node)) return false;
            const tag = readHtmlTag(doc.sliceString(node.from, node.to), node.from, node.to);
            if (tag) htmlTags.push(tag);
            return false;
          }

          case 'HorizontalRule':
            addLine(doc.lineAt(node.from).from, 'cm-md-hr');
            return false;

          case 'FencedCode':
          case 'CodeBlock': {
            const first = doc.lineAt(Math.max(node.from, range.from)).number;
            const last = doc.lineAt(Math.min(node.to, range.to)).number;
            for (let n = first; n <= last; n++) addLine(doc.line(n).from, 'cm-md-code-line');
            return false;
          }

          case 'Table': {
            const first = doc.lineAt(Math.max(node.from, range.from)).number;
            const last = doc.lineAt(Math.min(node.to, range.to)).number;
            for (let n = first; n <= last; n++) addLine(doc.line(n).from, 'cm-md-table-line');
            return false;
          }

          case 'LinkReference': {
            // Round 17: a table's metadata line is a link reference definition
            // to every markdown parser (which is exactly why it renders as
            // nothing anywhere else). In source mode it should still read as
            // part of the table it belongs to.
            const line = doc.lineAt(node.from);
            if (isTableAttrLine(line.text)) {
              addLine(line.from, 'cm-md-table-line');
              return false;
            }
            return true;
          }

          default:
            return true;
        }
      },
    });
  }

  // `<ins>`/`<mark>` pairs: markers dimmed always, folded away (and the content
  // styled) in live mode, exactly the way `**` and `~~` behave. Unpaired tags
  // stay plain source — half a construct is not one.
  const openTags: HtmlTagRef[] = [];
  // A node straddling two visible ranges is visited twice; the pairing stack
  // only works over a clean, ordered list.
  const seenTags = new Set<number>();
  htmlTags.sort((a, b) => a.from - b.from);
  for (const tag of htmlTags) {
    if (seenTags.has(tag.from)) continue;
    seenTags.add(tag.from);
    addMark(tag.from, tag.to, 'cm-md-marker');
    if (!tag.closing) {
      openTags.push(tag);
      continue;
    }
    let at = -1;
    for (let i = openTags.length - 1; i >= 0; i--) {
      if (openTags[i].name === tag.name) {
        at = i;
        break;
      }
    }
    if (at === -1) continue;
    const start = openTags[at];
    openTags.length = at;
    // An empty pair carries no text to style, and a zero-length mark is an
    // error in CodeMirror.
    if (tag.from > start.to) addMark(start.to, tag.from, INLINE_HTML[tag.name]);
    if (!live) continue;
    hide(start.from, start.to);
    hide(tag.from, tag.to);
  }

  for (const spec of ofm.specs) if (spec.kind === 'mark') addMark(spec.from, spec.to, spec.cls);

  return specs;
}

/**
 * Block widgets: mermaid fences, standalone image lines, GFM tables and
 * multi-fragment `<details>` disclosures. Only emitted in live mode and only
 * while the selection is outside the block, so moving the cursor in always
 * reveals the plain markdown source. A mermaid fence whose source *is* revealed
 * gets a preview widget below it instead.
 */
export function computeBlockSpecs({ doc, tree, selection, ranges, live, mdx }: ComputeOptions): BlockSpec[] {
  if (!live) return [];
  const specs: BlockSpec[] = [];
  const claimed: Span[] = [];

  // MDX comes first: a component swallows whole Markdown blocks (a table in a `<Tab>`, an image in a `<Card>`), so
  // its range is claimed even while the caret is inside it — the source then stays plain text, with no widget of the
  // Markdown inside it competing for the same characters.
  if (mdx) {
    for (const block of scanMdxBlocks(doc.sliceString(0, doc.length))) {
      claimed.push({ from: block.from, to: block.to });
      if (revealsBlock(selection, block.from, block.to)) continue;
      specs.push({ kind: 'mdx', from: block.from, to: block.to, mdxKind: block.kind, source: block.source });
    }
  }

  // Multi-fragment `<details>` goes first, because it swallows whole top-level
  // blocks: a table or an image inside the body would otherwise get its own
  // replacement *inside* the disclosure's range, and overlapping block
  // decorations take CodeMirror down. Claimed ranges are skipped outright below.
  for (const details of collectDetailsBlocks(doc, tree)) {
    // Caret inside: the whole construct falls back to plain markdown source,
    // and the blocks in its body behave exactly as they did before it existed.
    if (revealsBlock(selection, details.from, details.to)) continue;
    specs.push({ kind: 'details', ...details });
    claimed.push({ from: details.from, to: details.to });
  }

  for (const range of ranges) {
    tree.iterate({
      from: range.from,
      to: range.to,
      enter: (node) => {
        // Never the Document node itself — a claim covering the whole document
        // would otherwise end the scan before it starts.
        if (node.name !== 'Document' && covered(claimed, node.from, node.to)) return false;
        if (node.name === 'FencedCode') {
          collectMermaid(doc, node.node, selection, specs);
          collectBaseFence(doc, node.node, selection, specs);
          return false;
        }
        if (node.name === 'Image') {
          collectImage(doc, node.node, selection, specs);
          return false;
        }
        if (node.name === 'Table') {
          collectTable(doc, node.node, selection, specs);
          return false;
        }
        if (node.name === 'HTMLBlock') {
          collectHtml(doc, node.node, selection, specs);
          return false;
        }
        if (node.name === 'Paragraph' && collectPagetree(doc, node.node, selection, specs)) {
          return false; // the whole paragraph became a pagetree widget
        }
        return BLOCK_CONTAINERS.has(node.name);
      },
    });
  }

  return specs;
}

/** Describes a mermaid fence well enough to rewrite it as one text edit. */
export interface MermaidFence {
  /** Whole-block range, first line start to last line end. */
  from: number;
  to: number;
  /** Verbatim opening/closing fence lines, so info strings survive a rewrite. */
  open: string;
  close: string;
  code: string;
  /** `> ` for a fence in a callout body (open, close and code are then prefix-free), else `''`. */
  prefix: string;
}

/** The fence's code: inside a quote every line is its own CodeText node, so the first one's start to the last one's end. */
function fenceCode(doc: DocText, node: SyntaxNode): string {
  let from = -1;
  let to = -1;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== 'CodeText') continue;
    if (from < 0) from = child.from;
    to = child.to;
  }
  return from < 0 ? '' : doc.sliceString(from, to);
}

function readMermaidFence(doc: DocText, node: SyntaxNode): MermaidFence | null {
  // An unterminated fence has a single CodeMark; rendering it would swallow the
  // line the author is still typing.
  if (childrenNamed(node, 'CodeMark').length < 2) return null;
  const info = node.getChild('CodeInfo');
  if (!info) return null;
  const lang = doc.sliceString(info.from, info.to).trim().split(/\s+/)[0].toLowerCase();
  if (lang !== 'mermaid') return null;

  const first = doc.lineAt(node.from);
  const last = doc.lineAt(node.to);
  if (last.from === first.from) return null;

  const code = fenceCode(doc, node);
  const quote = inCallout(doc, node, first.number, last.number);
  if (quote === null) return null;
  if (quote) {
    // In a callout body: the fence starts after the `> `, and so does every line of it.
    if (first.from + quote.prefix.length !== node.from) return null;
    return {
      from: first.from,
      to: last.to,
      open: unquoteLine(first.text).text,
      close: unquoteLine(last.text).text,
      code: unquoteLines(code),
      prefix: quote.prefix,
    };
  }
  if (first.from !== node.from) return null; // indented or in a list — keep the source
  return {
    from: first.from,
    to: last.to,
    open: doc.sliceString(first.from, first.to),
    close: doc.sliceString(last.from, last.to),
    code,
    prefix: '',
  };
}

function collectMermaid(doc: DocText, node: SyntaxNode, selection: readonly Span[], out: BlockSpec[]): void {
  const fence = readMermaidFence(doc, node);
  if (!fence) return;

  // Caret inside the fence: plain markdown source, nothing else. Round 21 took
  // away the preview that used to hang under it — a click on a diagram now goes
  // straight to the visual editor, so the "source plus preview" halfway state
  // was only ever reached by typing a fence out or arrowing into one, and in
  // both cases the author is looking at the code they are writing.
  if (revealsBlock(selection, fence.from, fence.to)) return;
  out.push({ kind: 'mermaid', from: fence.from, to: fence.to, code: fence.code, ...quotedExtras(doc, node, fence.from, fence.to) });
}

/** A closed ```base fence at the start of a line, the caret outside it: its view replaces the YAML. */
function collectBaseFence(doc: DocText, node: SyntaxNode, selection: readonly Span[], out: BlockSpec[]): void {
  if (childrenNamed(node, 'CodeMark').length < 2) return;
  const info = node.getChild('CodeInfo');
  if (!info) return;
  if (doc.sliceString(info.from, info.to).trim().split(/\s+/)[0].toLowerCase() !== 'base') return;
  const first = doc.lineAt(node.from);
  const last = doc.lineAt(node.to);
  if (last.from === first.from) return;
  const quote = inCallout(doc, node, first.number, last.number);
  if (quote === null) return;
  if (first.from + (quote?.prefix.length ?? 0) !== node.from) return;
  if (revealsBlock(selection, first.from, last.to)) return;
  const code = fenceCode(doc, node);
  out.push({ kind: 'base', from: first.from, to: last.to, code: quote ? unquoteLines(code) : code, ...(quote ?? {}) });
}

/**
 * Round 17: a table's `[//]: # (folio-table: …)` metadata line sits ABOVE the
 * table (markdown/tableSyntax.ts explains why that placement and no other), so
 * the block the widget replaces has to start there — otherwise the line would
 * hang above the grid as a stray paragraph and the next edit would rewrite the
 * table without it. Returns the table's own first line when there is none.
 */
export function tableBlockStart(doc: DocText, tableFrom: number, quoted = false): number {
  const first = doc.lineAt(tableFrom);
  for (let number = first.number - 1; number >= Math.max(1, first.number - 2); number--) {
    const line = doc.line(number);
    const text = quoted ? unquoteLine(line.text).text : line.text;
    if (text.trim() === '') continue; // the blank line we write between them
    return isTableAttrLine(text) ? line.from : first.from;
  }
  return first.from;
}

/** A top-level blockquote line's `>` marker and the single space after it. */
const QUOTE_LEAD = /^>[ \t]?/;

/** Splits a quoted line into its `> ` lead and the content after it (no lead: `''`, text unchanged). */
export function unquoteLine(text: string): { lead: string; text: string } {
  const lead = QUOTE_LEAD.exec(text)?.[0] ?? '';
  return { lead, text: text.slice(lead.length) };
}

/** Writes `prefix` in front of every line of `text`; a blank line gets the prefix without its trailing space. */
export function quoteLines(text: string, prefix: string): string {
  if (prefix === '') return text;
  return text
    .split('\n')
    .map((line) => (line === '' ? prefix.trimEnd() : prefix + line))
    .join('\n');
}

/** The reverse of `quoteLines`: strips each line's `>` marker (and one space). */
export function unquoteLines(text: string): string {
  return text
    .split('\n')
    .map((line) => unquoteLine(line).text)
    .join('\n');
}

/** Callout line classes for a block of the callout `quote` that ends on line `lastLine`. */
function calloutFrame(doc: DocText, callout: Callout, lastLine: number): string {
  const kind = callout.rawType === 'toggle' ? 'toggle' : callout.type;
  const closing = lastLine >= doc.lineAt(callout.to).number ? ' cm-md-callout-last' : '';
  return `cm-md-callout cm-md-callout-${kind}${closing}`;
}

/**
 * Where a block-level node sits. `undefined`: not in a quote (the caller's own
 * rules apply). `null`: in a quote that is not a callout — nothing is drawn.
 * Otherwise the callout body it is directly part of: `prefix` is its `> `, and
 * every line of `first..last` must carry it.
 */
function inCallout(
  doc: DocText,
  block: SyntaxNode,
  firstLine: number,
  lastLine: number,
): { prefix: string; frame: string } | null | undefined {
  const parent = block.parent;
  if (parent?.name !== 'Blockquote') return undefined;
  const callout = readCallout(doc, parent);
  if (!callout) return null;
  const lead = unquoteLine(doc.line(firstLine).text).lead;
  if (lead === '') return null;
  for (let n = firstLine; n <= lastLine; n++) if (unquoteLine(doc.line(n).text).lead === '') return null;
  return { prefix: lead, frame: calloutFrame(doc, callout, lastLine) };
}

/** `prefix` and `frame` of a block range in a callout, or nothing at top level. */
function quotedExtras(doc: DocText, node: SyntaxNode, from: number, to: number): Quoted {
  const quote = inCallout(doc, node, doc.lineAt(from).number, doc.lineAt(to).number);
  return quote ?? {};
}

/**
 * CommonMark's lazy-continuation rule (§5.2): a line that carries neither a
 * blockquote's `>` marker nor a blank line before it keeps extending the
 * PARAGRAPH still open inside that blockquote — including a pipe-table's
 * header row. remark-gfm (the reading pipeline, markdown/strayTable.ts)
 * honours this and renders the swallowed lines as plain text of that
 * paragraph; CM's own GFM table extension does not — the moment a line lacks
 * `>` it just closes the Blockquote node and opens a fresh top-level Table
 * node right after it, which is indistinguishable from a real table UNLESS
 * this shape (an immediately-preceding, immediately-adjacent Blockquote whose
 * last block was a Paragraph) is checked for.
 *
 * Only a Paragraph can be lazily continued: a list or a heading closes the
 * blockquote outright, and a table right after THAT is a genuine new
 * top-level block — hence the check on the blockquote's last child, not just
 * "table right after a blockquote".
 */
function isLazyBlockquoteContinuation(doc: DocText, node: SyntaxNode): boolean {
  const prev = node.prevSibling;
  if (!prev || prev.name !== 'Blockquote') return false;
  const last = prev.lastChild;
  if (!last || last.name !== 'Paragraph' || last.to !== prev.to) return false;
  // Adjacent lines only: a blank line between the callout's text and the
  // table properly closes the blockquote, and what follows is a fresh block —
  // exactly the "table after a blank line inside the callout" case, which
  // stays a real table.
  return doc.lineAt(node.from).number === doc.lineAt(prev.to).number + 1;
}

function collectTable(doc: DocText, node: SyntaxNode, selection: readonly Span[], out: BlockSpec[]): void {
  const parent = node.parent;
  // Top level, or the body of a top-level callout (`> [!NOTE]` / `> [!toggle]-`):
  // the grid is drawn inside the callout's frame and every line keeps its `> `.
  // A table in a plain quote or a list keeps its markdown source.
  let callout: Callout | null = null;
  if (parent?.name === 'Blockquote') {
    callout = readCallout(doc, parent);
    if (!callout) return;
  } else if (parent?.name !== 'Document') return;
  // A pipe table that markdown does not consider a table at all (lazy
  // continuation of an open callout/blockquote paragraph, owner report) keeps
  // its markdown source too — drawing a grid here is disagreeing with reading
  // mode, which already marks this text `.folio-stray-table` instead.
  if (!callout && isLazyBlockquoteContinuation(doc, node)) return;
  const first = doc.lineAt(node.from);
  const last = doc.lineAt(node.to);

  if (!callout) {
    if (first.from !== node.from) return;
    const from = tableBlockStart(doc, node.from);
    if (revealsBlock(selection, from, last.to)) return;
    out.push({ kind: 'table', from, to: last.to, source: doc.sliceString(from, last.to) });
    return;
  }

  const lead = unquoteLine(first.text).lead;
  if (lead === '' || first.from + lead.length !== node.from) return;
  const from = tableBlockStart(doc, node.from, true);
  // Every line must carry the marker, or stripping it would eat table content.
  const rows: string[] = [];
  for (let n = doc.lineAt(from).number; n <= last.number; n++) {
    const parts = unquoteLine(doc.line(n).text);
    if (parts.lead === '') return;
    rows.push(parts.text);
  }
  if (revealsBlock(selection, from, last.to)) return;
  const kind = callout.rawType === 'toggle' ? 'toggle' : callout.type;
  const closing = last.number >= doc.lineAt(callout.to).number ? ' cm-md-callout-last' : '';
  out.push({
    kind: 'table',
    from,
    to: last.to,
    source: rows.join('\n'),
    prefix: lead,
    frame: `cm-md-callout cm-md-callout-${kind}${closing}`,
  });
}

function collectImage(doc: DocText, node: SyntaxNode, selection: readonly Span[], out: BlockSpec[]): void {
  const line = doc.lineAt(node.from);
  if (doc.lineAt(node.to).from !== line.from) return; // multi-line image syntax
  // An image alone on a callout body line keeps its widget; the `> ` is its prefix.
  const paragraph = node.parent;
  const quote = paragraph?.parent?.name === 'Blockquote' ? inCallout(doc, paragraph, line.number, line.number) : undefined;
  if (quote === null) return;
  const lead = quote?.prefix ?? '';
  // Only images that make up a whole line become block widgets; inline images
  // inside a sentence stay as source.
  if (doc.sliceString(line.from + lead.length, node.from).trim() !== '' || (lead && line.from + lead.length > node.from)) return;
  if (doc.sliceString(node.to, line.to).trim() !== '') return;
  if (revealsBlock(selection, line.from, line.to)) return;

  const marks = childrenNamed(node, 'LinkMark');
  const url = node.getChild('URL');
  if (!url || marks.length < 2) return;

  out.push({
    kind: 'image',
    from: line.from,
    to: line.to,
    alt: doc.sliceString(marks[0].to, marks[1].from),
    src: doc.sliceString(url.from, url.to),
    ...(quote ?? {}),
  });
}

const HTML_OPEN = /^<([a-zA-Z][a-zA-Z0-9-]*)[\s>/]/;
const HTML_IMAGE = /^<img\s+([^>]*?)\/?\s*>$/i;
const HTML_ATTRIBUTE = /([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

function decodeHtmlAttribute(value: string): string {
  const textarea = typeof document === 'undefined' ? null : document.createElement('textarea');
  if (textarea) {
    textarea.innerHTML = value;
    return textarea.value;
  }
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** A standalone HTML image written by ImageWidget when a custom size is selected. */
export function parseHtmlImage(text: string): { alt: string; src: string; width?: string } | null {
  const match = HTML_IMAGE.exec(text.trim());
  if (!match) return null;
  const attrs = new Map<string, string>();
  for (const attr of match[1].matchAll(HTML_ATTRIBUTE)) {
    attrs.set(attr[1].toLowerCase(), decodeHtmlAttribute(attr[2] ?? attr[3] ?? attr[4] ?? ''));
  }
  const src = attrs.get('src');
  if (!src) return null;
  const rawWidth = attrs.get('width');
  const width = rawWidth && /^(?:[1-9]|[1-9]\d|100)%$/.test(rawWidth) ? rawWidth : undefined;
  return { alt: attrs.get('alt') ?? '', src, width };
}

/**
 * Whether an HTML block stands on its own well enough to render.
 *
 * CommonMark ends an HTML block at a blank line, so `<details>` with blank lines
 * inside arrives as several fragments (`<details><summary>…</summary>`, then a
 * paragraph, then `</details>`). Rendering a fragment would produce markup that
 * sanitisation has to guess at, so only blocks that open and close the same tag
 * become widgets here; everything else keeps its source.
 *
 * The one construct that *is* stitched back together is exactly that split
 * `<details>` — but by `collectDetailsBlocks`, into a disclosure widget with a
 * markdown body, not by feeding half-open markup to the HTML renderer.
 */
export function isSelfContainedHtmlBlock(text: string): boolean {
  const trimmed = text.trim();
  const open = HTML_OPEN.exec(trimmed);
  if (!open) return false;
  const tag = open[1].toLowerCase();
  if (trimmed.endsWith('/>') && !trimmed.includes(`</${tag}`)) return true;
  return trimmed.toLowerCase().endsWith(`</${tag}>`);
}

function collectHtml(doc: DocText, node: SyntaxNode, selection: readonly Span[], out: BlockSpec[]): void {
  // Top level only: a block nested in a list or quote carries the list/quote
  // markers on its lines, and replacing them would eat the structure.
  if (node.parent?.name !== 'Document') return;
  const first = doc.lineAt(node.from);
  const last = doc.lineAt(node.to);
  if (first.from !== node.from) return;

  const html = doc.sliceString(first.from, last.to);
  const image = parseHtmlImage(html);
  if (image) {
    if (!revealsBlock(selection, first.from, last.to)) {
      out.push({ kind: 'image', from: first.from, to: last.to, ...image });
    }
    return;
  }
  if (!isSelfContainedHtmlBlock(html)) return;
  if (revealsBlock(selection, first.from, last.to)) return;

  const details = parseSelfContainedDetails(html);
  if (details) {
    out.push({ kind: 'details', from: first.from, to: last.to, ...details });
    return;
  }

  out.push({ kind: 'html', from: first.from, to: last.to, html });
}

/* --------------------------------------------- multi-fragment <details> -- */

/**
 * A `<details>` disclosure whose body is real markdown, and which therefore
 * reaches the parser as several sibling blocks (see `isSelfContainedHtmlBlock`:
 * CommonMark ends an HTML block at a blank line). The `/expand` template writes
 * exactly this shape, because without the blank lines the body would be raw
 * HTML and markdown inside it would not render at all.
 */
export interface DetailsBlock {
  /** Whole construct: start of the `<details>` line to end of the `</details>` line. */
  from: number;
  to: number;
  /** `<summary>` text, empty when the opening fragment carries none. */
  summary: string;
  /** Markdown between the two fragments, blank edge lines trimmed off. */
  body: string;
  /** `<details open>` — the widget starts expanded, as the reading view would. */
  open: boolean;
}

const DETAILS_OPEN = /^<details(\s[^>]*)?>/i;
const DETAILS_CLOSE = /^<\/details\s*>$/i;
const DETAILS_ANY_CLOSE = /<\/details\s*>/i;
const SUMMARY = /<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>/i;
const OPEN_ATTR = /(?:^|\s)open(?:\s|=|$)/i;

/**
 * `<details>…</details>` without markdown blocks inside is left by CommonMark
 * as a single HTMLBlock. For Folio it is still an Expand, so it has to go
 * through the same compact DetailsWidget, not the big universal HTML preview.
 */
export function parseSelfContainedDetails(text: string): Omit<DetailsBlock, 'from' | 'to'> | null {
  const trimmed = text.trim();
  const opening = DETAILS_OPEN.exec(trimmed);
  if (!opening) return null;
  const closeAt = trimmed.toLowerCase().lastIndexOf('</details');
  if (closeAt < opening[0].length) return null;
  let inner = trimmed.slice(opening[0].length, closeAt);
  let summary = '';
  const found = SUMMARY.exec(inner);
  if (found) {
    summary = found[1].trim();
    inner = inner.slice(0, found.index) + inner.slice(found.index + found[0].length);
  }
  return { summary, body: inner.trim(), open: OPEN_ATTR.test(opening[1] ?? '') };
}

/**
 * Read the opening fragment of a multi-block `<details>`: the `<details>` tag,
 * an optional `<summary>`, and nothing else.
 *
 * Returns null for a fragment that also closes the tag (that one is a whole
 * HTML block and keeps going through `HtmlBlockWidget`) and for one carrying
 * extra markup — the widget renders only the summary and the markdown body, so
 * anything it cannot show has to stay visible as source instead of vanishing.
 */
export function parseDetailsOpen(text: string): { summary: string; open: boolean } | null {
  const trimmed = text.trim();
  const opening = DETAILS_OPEN.exec(trimmed);
  if (!opening) return null;
  if (DETAILS_ANY_CLOSE.test(trimmed)) return null;

  let rest = trimmed.slice(opening[0].length);
  let summary = '';
  const found = SUMMARY.exec(rest);
  if (found) {
    summary = found[1].trim();
    rest = rest.slice(0, found.index) + rest.slice(found.index + found[0].length);
  }
  if (rest.trim() !== '') return null;

  return { summary, open: OPEN_ATTR.test(opening[1] ?? '') };
}

/** True when the fragment is nothing but the closing tag. */
export function isDetailsClose(text: string): boolean {
  return DETAILS_CLOSE.test(text.trim());
}

function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

/**
 * Pair every opening `<details>` fragment with its closing one across the
 * document's top-level blocks.
 *
 * Only top level: a disclosure nested in a list or a quote carries the list or
 * quote markers on its lines, and replacing those would eat the structure — the
 * same rule `collectHtml` and `collectTable` already follow. An unpaired
 * `<details>` yields nothing, so a half-typed block keeps its source.
 */
export function collectDetailsBlocks(doc: DocText, tree: Tree): DetailsBlock[] {
  const out: DetailsBlock[] = [];

  // Nested openers raise the level, so an inner `</details>` cannot close the outer block early and leave a stray
  // fragment behind it: a block ends at the next fragment with a lower level. One pass, because this runs on every caret move.
  const endOf = new Map<number, SyntaxNode>();
  const waiting: { from: number; level: number }[] = [];
  let level = 0;
  for (let node = tree.topNode.firstChild; node; node = node.nextSibling) {
    if (node.name !== 'HTMLBlock') continue;
    const text = doc.sliceString(node.from, node.to);
    level += countMatches(text, /<details\b/gi) - countMatches(text, /<\/details\b/gi);
    while (waiting.length > 0 && waiting[waiting.length - 1].level > level) endOf.set(waiting.pop()!.from, node);
    waiting.push({ from: node.from, level });
  }

  for (let child = tree.topNode.firstChild; child; child = child.nextSibling) {
    if (child.name !== 'HTMLBlock') continue;
    const openLine = doc.lineAt(child.from);
    if (openLine.from !== child.from) continue;
    const head = parseDetailsOpen(doc.sliceString(child.from, child.to));
    if (!head) continue;

    // Only a bare `</details>` line ends the construct: a fragment that
    // carries more markup would be swallowed by the replacement.
    const close = endOf.get(child.from);
    if (!close || !isDetailsClose(doc.sliceString(close.from, close.to))) continue;

    const bodyFrom = Math.min(doc.lineAt(child.to).to, doc.lineAt(close.from).from);
    out.push({
      from: openLine.from,
      to: doc.lineAt(close.to).to,
      summary: head.summary,
      body: trimBlankLines(doc.sliceString(bodyFrom, doc.lineAt(close.from).from)),
      open: head.open,
    });
    child = close; // resume after the closing fragment
  }

  return out;
}

function trimBlankLines(text: string): string {
  const lines = text.split('\n');
  while (lines.length > 0 && lines[0].trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.join('\n');
}

/** True when [from, to] sits wholly inside one of `spans`. */
function covered(spans: readonly Span[], from: number, to: number): boolean {
  for (const span of spans) if (span.from <= from && to <= span.to) return true;
  return false;
}

/* ----------------------------------------------------------- callouts -- */

/**
 * A `> [!type]` blockquote: the marker line, plus the extent of the quote so the
 * frame can be drawn line by line. GitHub's five alerts and Obsidian's callouts
 * (`> [!info]- Title`, `> [!my-custom]`) are the same thing here.
 */
export interface Callout {
  /** The look: one of the five kinds (an unknown type is a note). */
  type: CalloutType;
  /** What the author wrote between `[!` and `]`, lowercased. */
  rawType: string;
  /** `+` / `-` after the marker: foldable, open / closed. */
  fold: CalloutFold | null;
  /** The custom icon (`[!note|🚀]`) and colour (`[!note|purple]`) from the marker's metadata. */
  emoji: string | null;
  color: CalloutColor | null;
  /** The title typed after the marker, '' when none. */
  title: string;
  from: number;
  to: number;
  /** The literal `[!info]` and its fold sign, which live mode swaps for the callout's own heading. */
  markerFrom: number;
  markerTo: number;
  /** The title text on the marker line, or -1 / -1 without one. */
  titleFrom: number;
  titleTo: number;
}

/**
 * The default label is not drawn while the caret sits in an empty title: the marker line is `> [!WARNING] `
 * (a blank after the marker, no title text) and the caret is after that blank. Erasing the label leaves exactly
 * that state; leaving the line brings the label back.
 */
export function hidesLabel(doc: DocText, selection: readonly Span[], callout: Callout): boolean {
  if (callout.titleFrom >= 0) return false;
  const end = doc.lineAt(callout.from).to;
  if (callout.markerTo >= end) return false;
  return selection.some((r) => r.from === r.to && r.from > callout.markerTo && r.from <= end);
}

/** The quote prefix in front of the marker: `>` and the blanks after it. */
const QUOTE_PREFIX = /^>[ \t]*/;

/**
 * Whether a line is a callout's marker line (`> [!NOTE] Title`, `> [!toggle]-`).
 * A line style or a quote toggle applied to it (`> # [!NOTE]`, `[!NOTE]`)
 * turns the callout into a quote showing its marker as text, so those edits
 * leave it alone.
 */
export function isCalloutMarkerLine(text: string): boolean {
  const prefix = QUOTE_PREFIX.exec(text);
  return prefix !== null && matchCalloutLine(text.slice(prefix[0].length)) !== null;
}

/**
 * The marker grammar is `matchCalloutLine` (shared/ofm/callout.ts) — the very
 * function the reading view's transform uses, so a block that reads as a
 * callout here reads as one there too: any type word, any case, an optional
 * fold sign and title. It must open the quote's first line, right after the
 * `>`; `> !NOTE` (no brackets, as an early importer wrote it) and
 * `> [!note]x` are just quotes.
 */
export function readCallout(doc: DocText, node: SyntaxNode): Callout | null {
  // Top level and unindented: a quote nested in a list shares its line with the
  // list marker, and a whole-line frame would be drawn around that too.
  if (node.name !== 'Blockquote' || node.parent?.name !== 'Document') return null;
  const line = doc.lineAt(node.from);
  if (line.from !== node.from) return null;

  const prefix = QUOTE_PREFIX.exec(line.text);
  if (!prefix) return null;
  const marker = matchCalloutLine(line.text.slice(prefix[0].length));
  if (!marker) return null;
  const markerFrom = line.from + prefix[0].length;

  // The marker has to open the quote's first paragraph, the way it does in the
  // reading view's tree (an indented-code or heading first line is no callout).
  let first = node.firstChild;
  while (first && first.name === 'QuoteMark') first = first.nextSibling;
  if (first?.name !== 'Paragraph' || first.from !== markerFrom) return null;

  return {
    type: calloutKind(marker.type),
    rawType: marker.type,
    fold: marker.fold,
    emoji: marker.emoji,
    color: marker.color,
    title: marker.title,
    from: node.from,
    to: node.to,
    markerFrom,
    markerTo: markerFrom + marker.length,
    titleFrom: marker.titleFrom < 0 ? -1 : markerFrom + marker.titleFrom,
    titleTo: marker.titleFrom < 0 ? -1 : markerFrom + marker.titleFrom + marker.title.length,
  };
}

/** `[!type]` opening a paragraph that is the first block of a quote - a callout marker, whether or not the live editor frames that quote. */
function isNestedCalloutMarker(doc: DocText, link: SyntaxNode): boolean {
  const paragraph = link.parent;
  if (paragraph?.name !== 'Paragraph' || paragraph.parent?.name !== 'Blockquote' || link.from !== paragraph.from) return false;
  return matchCalloutLine(doc.sliceString(link.from, doc.lineAt(link.from).to)) !== null;
}

// The line grammar lives in shared/pagetreeLine.ts (the Lezer extension reads it too).
export { PAGETREE_DEFAULT_DEPTH, PAGETREE_MIN_DEPTH, PAGETREE_MAX_DEPTH, parsePagetreeLine };

function collectPagetree(
  doc: DocText,
  node: SyntaxNode,
  selection: readonly Span[],
  out: BlockSpec[],
): boolean {
  // Top level or a callout body, and the directive must be the whole paragraph —
  // a directive indented into a list or wrapped in prose keeps its source.
  const line = doc.lineAt(node.from);
  const quote = inCallout(doc, node, line.number, doc.lineAt(node.to).number);
  if (quote === null) return false;
  if (!quote && node.parent?.name !== 'Document') return false;
  const lead = quote?.prefix ?? '';
  if (line.from + lead.length !== node.from || line.to !== node.to) return false;

  const parsed = parsePagetreeLine(line.text.slice(lead.length));
  if (!parsed) return false;
  // Still a directive even while the cursor sits on it — just shown as source;
  // returning true keeps the paragraph from being descended into either way.
  if (revealsBlock(selection, line.from, line.to)) return true;

  out.push({ kind: 'pagetree', from: line.from, to: line.to, depth: parsed.depth, ...(quote ?? {}) });
  return true;
}

/**
 * The text edit behind the task-list checkbox: flips `[ ]` <-> `[x]` on the line
 * containing `lineFrom`. Returns null when the line holds no task marker, so the
 * widget can never write something the markdown doesn't already say.
 */
export function taskToggleEdit(
  lineText: string,
  lineFrom: number,
): { from: number; to: number; insert: string } | null {
  const match = /^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\]/.exec(lineText);
  if (!match) return null;
  const at = lineFrom + match[1].length + 1;
  return { from: at, to: at + 1, insert: match[2] === ' ' ? 'x' : ' ' };
}

/* ------------------------------------------------- lookups used on commit -- */

function enclosing(tree: Tree, pos: number, name: string): SyntaxNode | null {
  // Both sides, because a widget anchored at a block's very end resolves
  // forward into whatever follows it.
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name === name) return node;
    }
  }
  return null;
}

/** `enclosing`, also from a position in a callout line's `> ` lead — where a widget in a callout starts. */
function enclosingInLine(doc: DocText, tree: Tree, pos: number, name: string): SyntaxNode | null {
  const found = enclosing(tree, pos, name);
  if (found) return found;
  const line = doc.lineAt(pos);
  const lead = unquoteLine(line.text).lead.length;
  return lead > 0 && pos < line.from + lead ? enclosing(tree, line.from + lead, name) : null;
}

/**
 * Re-resolve the mermaid fence containing `pos`. Widgets call this at save time
 * rather than trusting the offsets they were built with, because remote peers
 * may have shifted or deleted the block in the meantime.
 */
export function mermaidFenceAt(doc: DocText, tree: Tree, pos: number): MermaidFence | null {
  const node = enclosingInLine(doc, tree, pos, 'FencedCode');
  return node ? readMermaidFence(doc, node) : null;
}

/**
 * Re-resolve the table containing `pos`, as whole-line bounds — the metadata
 * line above it included, both when looking up and when reporting back. `pos`
 * may itself be on that line: it is where the widget starts, so that is exactly
 * what `posAtDOM` hands back when an edit is committed.
 */
export function tableRangeAt(doc: DocText, tree: Tree, pos: number): TableRange | null {
  let node = enclosingInLine(doc, tree, pos, 'Table');
  if (!node) {
    const line = doc.lineAt(pos);
    if (!isTableAttrLine(unquoteLine(line.text).text)) return null;
    // Look past the metadata line (and the blank line after it) for the table.
    for (let number = line.number + 1; number <= Math.min(doc.lines, line.number + 2); number++) {
      const next = doc.line(number);
      if (unquoteLine(next.text).text.trim() === '') continue;
      node = enclosing(tree, next.from + unquoteLine(next.text).lead.length, 'Table');
      break;
    }
    if (!node) return null;
  }
  const quoted = node.parent?.name === 'Blockquote';
  const from = tableBlockStart(doc, node.from, quoted);
  return { from, to: doc.lineAt(node.to).to, prefix: quoted ? unquoteLine(doc.lineAt(from).text).lead : '' };
}

/** `tableRangeAt`'s answer: the `> ` prefix is non-empty for a table inside a callout. */
export interface TableRange extends Span {
  prefix: string;
}

/**
 * True when a page has no real content yet — nothing at all, or just its H1
 * (with any amount of blank space around it). Drives the ghost hint that tells
 * a new author which keys open the block, page and emoji pickers.
 */
export function isEffectivelyEmpty(text: string): boolean {
  return text.replace(/^\s*#[ \t]+[^\n]*\n?/, '').trim() === '';
}
