/**
 * Wiring between the pure decoration computation and CodeMirror's view layer.
 *
 * Split in two on purpose: CodeMirror refuses block-level replacements coming
 * from a ViewPlugin ("Block decorations may not be specified via plugins"), so
 * mermaid/image blocks live in a StateField while the cheap, viewport-bound
 * inline decorations live in a ViewPlugin.
 */
import { tableCellHighlights } from './table/table-cell-highlights';
import { syntaxTree } from '@codemirror/language';
import { Facet, StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type Command, type DecorationSet, type ViewUpdate, type WidgetType } from '@codemirror/view';
import {
  computeBlockSpecs,
  computeInlineSpecs,
  type BlockSpec,
  type InlineSpec,
} from './live-decorations';
import { blockWidgetNav } from './block-nav';
import { blockAnchorField } from './editor-services';
import { BlockSlotWidget } from './block-slot';
import { DetailsWidget } from './details-widget';
import { emptyPageHint } from './empty-hint';
import { currentLanguage, languageChangedEffect } from './i18n-reload';
import { HtmlBlockWidget } from './html-widget';
import { MdxBlockWidget } from './mdx-widget';
import { isMdxPagePath } from '../markdown/mdx';
import { linkEditingGuard } from './link-guard';
import { PagetreeWidget } from './pagetree-widget';
import { BaseFenceWidget } from './base-widget';
import { MermaidWidget } from './mermaid-widgets';
import { resolveAssetSrc } from './paths';
import { tableMatch, tableSearch } from './table/cm/table-search';
import { tablePositions } from './table/cm/table-position';
import { TableWidget, tableCellRescue, tableRangeClipboard } from './table/cm/table-widget';
import { StatusWidget } from './status-widget';
import { calloutTitleEditing } from './callout-title';
import { ToggleLabelWidget, toggleField, toggleSignature, isToggleCollapsed } from './toggle-fold';
import { BulletWidget, CalloutLabelWidget, ImageWidget, TaskCheckboxWidget } from './widgets';

export interface PageContext {
  space: string;
  /** Page path relative to the space root — relative image srcs resolve against its directory. */
  pagePath: string;
  /** Current page's ULID — the `::pagetree` widget fetches its subtree by id. */
  pageId: string;
  /**
   * Share-link token when this editor is a session-free guest's (round 8).
   * Asset URLs need it appended or /files answers 401 — see resolveAssetSrc.
   */
  shareToken?: string;
  /** Attachments the index resolved by name (see resolveAssetSrc); absent until the page's links arrive. */
  attachment?: (src: string) => string | undefined;
}

/** True when the page this editor holds is an `.mdx` file: its ESM lines and JSX components fold into blocks. */
export function isMdxState(state: EditorState): boolean {
  return isMdxPagePath(state.facet(pageContextFacet).pagePath);
}

const EMPTY_CONTEXT: PageContext = { space: '', pagePath: '', pageId: '' };

/** True in live mode; false in source mode (styling only, no folding or widgets). */
export const liveModeFacet = Facet.define<boolean, boolean>({
  combine: (values) => values.length > 0 && values[values.length - 1],
});

/** Live mode (true) or source mode (false) of an editor state. */
export function isLive(state: EditorState): boolean {
  return state.facet(liveModeFacet);
}

/** A command that does nothing (returns false, so the next one runs) in source mode. */
export function liveOnly(command: Command): Command {
  return (view) => isLive(view.state) && command(view);
}

export const pageContextFacet = Facet.define<PageContext, PageContext>({
  combine: (values) => values[values.length - 1] ?? EMPTY_CONTEXT,
});

const hidden = Decoration.replace({});

function inlineDecoration(spec: InlineSpec, lang: string, state: EditorState): Range<Decoration> | null {
  switch (spec.kind) {
    case 'hide':
      return hidden.range(spec.from, spec.to);
    case 'mark':
      return Decoration.mark({ class: spec.cls }).range(spec.from, spec.to);
    case 'line':
      return Decoration.line(spec.style ? { class: spec.cls, attributes: { style: spec.style } } : { class: spec.cls }).range(
        spec.pos,
      );
    case 'bullet':
      return Decoration.replace({ widget: new BulletWidget(spec.level) }).range(spec.from, spec.to);
    case 'task':
      return Decoration.replace({ widget: new TaskCheckboxWidget(spec.checked) }).range(spec.from, spec.to);
    case 'status':
      return Decoration.replace({ widget: new StatusWidget(spec.label, spec.color, lang) }).range(spec.from, spec.to);
    case 'callout':
      if (spec.rawType === 'toggle') {
        const collapsed = isToggleCollapsed(state, state.doc.lineAt(spec.from).from);
        return Decoration.replace({ widget: new ToggleLabelWidget(collapsed, spec.hasTitle, lang) }).range(spec.from, spec.to);
      }
      // Carries the language for the same reason the block widgets do: the
      // label is translated text baked into the widget's DOM (round 22).
      return Decoration.replace({
        widget: new CalloutLabelWidget(spec.type, spec.rawType, spec.fold, spec.hasTitle, lang, spec.emoji),
      }).range(spec.from, spec.to);
  }
}

/** A block widget, placed in a slot that holds its margins so CodeMirror measures its real height (block-slot.ts). */
function block(widget: WidgetType, frame = ''): Decoration {
  return Decoration.replace({ widget: new BlockSlotWidget(widget, frame), block: true });
}

function blockDecoration(spec: BlockSpec, ctx: PageContext, lang: string): Range<Decoration> {
  switch (spec.kind) {
    case 'mermaid':
      return block(new MermaidWidget(spec.code), spec.frame).range(spec.from, spec.to);
    case 'table':
      return block(new TableWidget(spec.source, lang, spec.from, spec.to), spec.frame).range(spec.from, spec.to);
    case 'html': {
      const widget = new HtmlBlockWidget(spec.html, ctx.space, ctx.pagePath, lang);
      return block(widget).range(spec.from, spec.to);
    }
    case 'mdx': {
      const widget = new MdxBlockWidget(spec.mdxKind, spec.source, ctx.space, ctx.pagePath, lang);
      return block(widget).range(spec.from, spec.to);
    }
    case 'pagetree': {
      const widget = new PagetreeWidget(ctx.pageId, spec.depth, lang);
      return block(widget, spec.frame).range(spec.from, spec.to);
    }
    case 'base': {
      const widget = new BaseFenceWidget(spec.code, ctx.space, ctx.pageId, lang);
      return block(widget, spec.frame).range(spec.from, spec.to);
    }
    case 'details': {
      const widget = new DetailsWidget(
        spec.summary,
        spec.body,
        spec.open,
        ctx.space,
        ctx.pagePath,
        lang,
      );
      return block(widget).range(spec.from, spec.to);
    }
    case 'image': {
      const widget = new ImageWidget(
        spec.alt,
        spec.src,
        resolveAssetSrc(spec.src, ctx.space, ctx.pagePath, ctx.shareToken, ctx.attachment),
        spec.width,
      );
      return block(widget, spec.frame).range(spec.from, spec.to);
    }
  }
}

function buildBlockDecorations(state: EditorState): DecorationSet {
  if (!isLive(state)) return Decoration.none;
  const ctx = state.facet(pageContextFacet);
  const specs = computeBlockSpecs({
    doc: state.doc,
    tree: syntaxTree(state),
    selection: state.field(tableMatch)?.cell ? [] : state.selection.ranges,
    // Block widgets change the editor's vertical layout, so they cannot be
    // limited to the viewport; the scan only descends into block containers.
    ranges: [{ from: 0, to: state.doc.length }],
    live: true,
    mdx: isMdxState(state),
  });
  // A collapsed toggle hides its body with a block replacement of its own (toggle-fold.ts); a block inside it
  // would overlap that range, so it is not drawn while the toggle is closed.
  const collapsed = (state.field(toggleField, false)?.blocks ?? []).filter((b) => b.collapsed);
  const visible = specs.filter(
    (spec) => !('prefix' in spec && spec.prefix && collapsed.some((b) => spec.from >= b.bodyFrom && spec.to <= b.to)),
  );
  return Decoration.set(
    visible.map((spec) => blockDecoration(spec, ctx, currentLanguage())),
    true,
  );
}

const blockWidgets = StateField.define<DecorationSet>({
  create: (state) => buildBlockDecorations(state),
  update(value, tr) {
    if (
      tr.docChanged ||
      tr.selection ||
      tr.reconfigured ||
      tr.effects.some((effect) => effect.is(languageChangedEffect)) ||
      toggleSignature(tr.state) !== toggleSignature(tr.startState) ||
      syntaxTree(tr.state) !== syntaxTree(tr.startState)
    ) {
      return buildBlockDecorations(tr.state);
    }
    return value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** Grid bounds including formatting. Source mode has no grid decoration. */
export function foldedTableAt(state: EditorState, pos: number): { from: number; to: number } | null {
  let table: { from: number; to: number } | null = null;
  state.field(blockWidgets, false)?.between(pos, pos, (from, to, decoration) => {
    const slot = decoration.spec.widget;
    if (slot instanceof BlockSlotWidget && slot.inner instanceof TableWidget) table = { from, to };
  });
  return table;
}

interface InlineDecorations {
  /** Everything rendered: hidden markers, styling marks, checkboxes, callout labels. */
  decorations: DecorationSet;
  /**
   * Just the hidden ('hide') ranges — the ones with nothing rendered in their
   * place. Fed to `EditorView.atomicRanges` so the caret can't rest strictly
   * inside a folded marker, where it would look identical to a legal
   * position but split the raw markdown if the user typed or hit Enter.
   */
  atomic: DecorationSet;
  /** Some folded range was left as source because the caret sits strictly inside it. */
  revealed: boolean;
}

function buildInlineDecorations(view: EditorView, allowReveal: boolean): InlineDecorations {
  const state = view.state;
  const specs = computeInlineSpecs({
    doc: state.doc,
    tree: syntaxTree(state),
    selection: state.selection.ranges,
    ranges: scanRanges(view, allowReveal),
    live: isLive(state),
  });
  const lang = currentLanguage();
  const ranges: Range<Decoration>[] = [];
  const atomicRanges: Range<Decoration>[] = [];
  let revealed = false;
  for (const spec of specs) {
    // While typing (`allowReveal`), a caret strictly inside a range that would fold away (`{.g|}` the moment
    // the half-typed attribute parses, `[label](|)`, `:status[D|one]{…}`) was
    // put there by typing: such a range is never reachable by navigation (it is
    // atomic), so folding it now makes the browser push the caret out past its
    // end and the rest of the keystrokes land behind it. Leave it as source
    // until the caret leaves; the plugin rebuilds then (see `revealed`).
    if (allowReveal && (spec.kind === 'hide' || spec.kind === 'status') && caretStrictlyInside(state, spec.from, spec.to)) {
      revealed = true;
      continue;
    }
    const deco = inlineDecoration(spec, lang, state);
    if (!deco) continue;
    ranges.push(deco);
    // 'bullet' is the list marker's glyph: same story, the caret must not rest
    // inside the `-` it replaces.
    // 'status' is the badge of a `:status[…]` tag: one atom, the caret steps
    // over it and Backspace/Delete remove the whole tag (editing is the popover).
    // 'hide' ranges are the folded markers link-guard.ts/block-nav.ts guard;
    // 'callout' is the `[!NOTE]` label widget — not hidden (it renders an
    // icon + name), but just as much a trap: without this, the caret can
    // still rest strictly inside the label's own two characters' worth of
    // text, which looks exactly like "on the label" (see block-nav.ts for the
    // rest of that fix — this alone only keeps the caret off the label
    // itself, not off the whole line it sits on).
    if (spec.kind === 'hide' || spec.kind === 'callout' || spec.kind === 'bullet' || spec.kind === 'status') atomicRanges.push(deco);
  }
  return { decorations: Decoration.set(ranges, true), atomic: Decoration.set(atomicRanges, true), revealed };
}

/** The marker line of an empty-titled callout (`> [!NOTE] `) the caret is in, or -1: its label is not drawn then (hidesLabel). */
function emptyTitleCaret(state: EditorState): number {
  for (const range of state.selection.ranges) {
    if (!range.empty) continue;
    const line = state.doc.lineAt(range.head);
    const marker = /^(>[ \t]*\[![^\]]*\][+-]?)[ \t]+$/.exec(line.text);
    if (marker && range.head > line.from + marker[1].length) return line.from;
  }
  return -1;
}

/** Head or anchor of any selection range strictly inside (from, to), whether the range is empty or not. */
function caretStrictlyInside(state: EditorState, from: number, to: number): boolean {
  return state.selection.ranges.some((r) => (r.head > from && r.head < to) || (r.anchor > from && r.anchor < to));
}

/**
 * The visible ranges, plus the line of every selection end that lies outside them while a reveal may apply:
 * a caret scrolled off-screen must not lose its revealed range (the rebuild would fold around it).
 */
function scanRanges(view: EditorView, allowReveal: boolean): readonly { from: number; to: number }[] {
  if (!allowReveal) return view.visibleRanges;
  const extra: { from: number; to: number }[] = [];
  for (const r of view.state.selection.ranges) {
    for (const pos of [r.head, r.anchor]) {
      if (view.visibleRanges.some((v) => pos >= v.from && pos <= v.to)) continue;
      const line = view.state.doc.lineAt(pos);
      extra.push({ from: line.from, to: line.to });
    }
  }
  return extra.length ? [...view.visibleRanges, ...extra] : view.visibleRanges;
}

const inlineDecorations = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    atomic: DecorationSet;
    revealed: boolean;

    constructor(view: EditorView) {
      ({ decorations: this.decorations, atomic: this.atomic, revealed: this.revealed } = buildInlineDecorations(view, false));
    }

    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        (update.selectionSet && (this.revealed || emptyTitleCaret(update.state) !== emptyTitleCaret(update.startState))) ||
        update.viewportChanged ||
        toggleSignature(update.state) !== toggleSignature(update.startState) ||
        update.transactions.some(
          (tr) => tr.reconfigured || tr.effects.some((effect) => effect.is(languageChangedEffect)),
        ) ||
        syntaxTree(update.state) !== syntaxTree(update.startState)
      ) {
        const typing = update.transactions.some((tr) => tr.isUserEvent('input'));
        ({ decorations: this.decorations, atomic: this.atomic, revealed: this.revealed } = buildInlineDecorations(
          update.view,
          typing || this.revealed,
        ));
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

/** Extensions that render the live preview; `liveModeFacet` switches folding on and off. */
export const livePreview: Extension = [
  blockAnchorField,
  emptyPageHint,
  toggleField,
  calloutTitleEditing,
  tableSearch,
  blockWidgets,
  tableCellHighlights,
  inlineDecorations,
  // Folded markers (link brackets, emphasis/strikethrough marks, etc.) render
  // as nothing, so without this the caret can be moved or clicked strictly
  // inside one — a position indistinguishable from a legal one until you type
  // or hit Enter there. See link-guard.ts for the follow-up: even the (legal)
  // boundary right next to a folded link marker needs Enter/Backspace/Delete
  // handled specially, which atomicRanges alone doesn't cover.
  EditorView.atomicRanges.of((view) => view.plugin(inlineDecorations)?.atomic ?? Decoration.none),
  linkEditingGuard,
  // Arrow-key travel across a block widget (table, mermaid, image, details,
  // html, pagetree) or a callout's label line — see block-nav.ts. Same
  // precedence tier as linkEditingGuard, different keys, so order between the
  // two doesn't matter.
  blockWidgetNav,
  // Rides along with the table widget: it is what gets a half-typed cell into
  // the document when the widget is torn down mid-edit (source mode, a
  // language switch, a remote edit) — see table-widget.ts, "draft rescue".
  tableCellRescue,
  // Carries each table widget's recorded position through document changes (table/cm/table-position.ts).
  tablePositions,
  // Copy / cut of a shift-click range of cells, and a pasted Markdown table
  // or image going in as a block. Ahead of the paste chooser and copyMarkdown in
  // index.tsx, which would otherwise take those events first.
  tableRangeClipboard,
];

/** Per-mode configuration, meant to be swapped through a Compartment. */
export function livePreviewConfig(live: boolean, ctx: PageContext): Extension {
  return [liveModeFacet.of(live), pageContextFacet.of(ctx)];
}
