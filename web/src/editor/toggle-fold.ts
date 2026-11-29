/**
 * The folding half of the `> [!toggle]` block (the Folio expand block: an
 * Obsidian foldable callout of its own type, drawn as a neutral toggle).
 *
 * Folding is VIEW state, never a document edit: a StateField remembers which
 * toggles the reader collapsed (keyed by the block's start, mapped through
 * changes), and a collapsed block hides everything after its title line with one
 * block replacement. A toggle starts as its marker says (`-` collapsed, `+` or
 * nothing expanded). A caret that ends up inside a collapsed body (undo, search,
 * Enter in the title) opens it again.
 *
 * The title line itself is the callout machinery's: the `> ` and `[!toggle]+`
 * are hidden, the title stays plain editable text. See callout-title.ts for the
 * editing rules shared with every callout.
 */
import { syntaxTree } from '@codemirror/language';
import { EditorSelection, StateEffect, StateField, type EditorState, type Range } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { calloutLabel } from './widgets';
import { t } from './i18n';
import { languageChangedEffect } from './i18n-reload';
import { readCallout } from './live-decorations';
import { registerToggleFolder } from './toggle-registry';
import { isMdxState, liveModeFacet } from './live-preview';

export const TOGGLE_TYPE = 'toggle';

/** Collapse or expand one toggle. `pos` is its start offset in the document AFTER the transaction. */
export const setToggleCollapsed = StateEffect.define<{ pos: number; collapsed: boolean }>();

export interface ToggleBlock {
  /** Start of the marker line. */
  from: number;
  /** End of the title line. */
  headTo: number;
  /** Start of the first body line; > `to` when the block has no body. */
  bodyFrom: number;
  to: number;
  collapsed: boolean;
}

interface ToggleState {
  choice: ReadonlyMap<number, boolean>;
  blocks: readonly ToggleBlock[];
  decorations: DecorationSet;
  atomic: DecorationSet;
  /** Which blocks are collapsed, as a string: lets the inline plugin tell when its chevrons are stale. */
  signature: string;
}

const EMPTY: ToggleState = { choice: new Map(), blocks: [], decorations: Decoration.none, atomic: Decoration.none, signature: '' };

class TailWidget extends WidgetType {
  eq(): boolean {
    return true;
  }
  get estimatedHeight(): number {
    return 0;
  }
  toDOM(): HTMLElement {
    const tail = document.createElement('div');
    tail.className = 'cm-md-toggle__tail';
    return tail;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

const tail = Decoration.replace({ widget: new TailWidget(), block: true });

/** The chevron and (without a title) a faint name — in place of `[!toggle]+`. */
export class ToggleLabelWidget extends WidgetType {
  constructor(
    readonly collapsed: boolean,
    readonly hasTitle: boolean,
    readonly lang: string,
  ) {
    super();
  }

  eq(other: ToggleLabelWidget): boolean {
    return other.collapsed === this.collapsed && other.hasTitle === this.hasTitle && other.lang === this.lang;
  }

  toDOM(view?: EditorView): HTMLElement {
    const label = document.createElement('span');
    label.className = 'cm-md-callout__label cm-md-toggle__label';
    const chevron = document.createElement('span');
    chevron.className = 'cm-md-toggle__chevron';
    if (!this.collapsed) chevron.classList.add('cm-md-toggle__chevron--open');
    chevron.setAttribute('role', 'button');
    chevron.setAttribute('aria-label', t('details.toggle'));
    chevron.setAttribute('aria-expanded', String(!this.collapsed));
    chevron.title = t('details.toggle');
    if (view) {
      // Keep the caret where it is: a mousedown reaching the editor would move it.
      chevron.addEventListener('mousedown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      chevron.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        toggleFoldAt(view, view.state.doc.lineAt(view.posAtDOM(label)).from);
      });
    }
    label.appendChild(chevron);
    if (!this.hasTitle) {
      const name = document.createElement('span');
      name.className = 'cm-md-toggle__placeholder';
      name.textContent = calloutLabel(TOGGLE_TYPE);
      label.appendChild(name);
    }
    return label;
  }

  ignoreEvent(event: Event): boolean {
    return (event.target as HTMLElement | null)?.closest?.('.cm-md-toggle__chevron') != null;
  }
}

function collect(state: EditorState, choice: Map<number, boolean>): ToggleBlock[] {
  if (!state.facet(liveModeFacet) || isMdxState(state)) return [];
  const doc = state.doc;
  const out: ToggleBlock[] = [];
  for (let node = syntaxTree(state).topNode.firstChild; node; node = node.nextSibling) {
    if (node.name !== 'Blockquote') continue;
    const callout = readCallout(doc, node);
    if (!callout || callout.rawType !== TOGGLE_TYPE) continue;
    const head = doc.lineAt(callout.from);
    const hasBody = callout.to > head.to;
    const bodyFrom = hasBody ? head.to + 1 : callout.to + 1;
    // Closed unless `+`, as Reading shows it; a caret in the body (typing a new one) keeps it open.
    let collapsed = hasBody && (choice.get(callout.from) ?? callout.fold !== '+');
    if (collapsed && state.selection.ranges.some((r) => r.head >= bodyFrom && r.head <= callout.to)) {
      collapsed = false;
      choice.set(callout.from, false);
    }
    out.push({ from: callout.from, headTo: head.to, bodyFrom, to: callout.to, collapsed });
  }
  return out;
}

function compute(state: EditorState, choice: Map<number, boolean>): ToggleState {
  const blocks = collect(state, choice);
  const out: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  for (const block of blocks) {
    if (!block.collapsed) continue;
    out.push(Decoration.line({ class: 'cm-md-toggle--collapsed' }).range(block.from));
    const hidden = tail.range(block.bodyFrom, block.to);
    out.push(hidden);
    atomic.push(hidden);
  }
  return {
    choice,
    blocks,
    decorations: Decoration.set(out, true),
    atomic: Decoration.set(atomic, true),
    signature: blocks.map((b) => (b.collapsed ? '1' : '0')).join(''),
  };
}

export const toggleField = StateField.define<ToggleState>({
  create: (state) => compute(state, new Map()),
  update(value, tr) {
    const effects = tr.effects.filter((effect) => effect.is(setToggleCollapsed));
    const relevant =
      tr.docChanged ||
      effects.length > 0 ||
      tr.reconfigured ||
      syntaxTree(tr.state) !== syntaxTree(tr.startState) ||
      (tr.selection && value.blocks.some((b) => b.collapsed));
    if (!relevant && !tr.effects.some((effect) => effect.is(languageChangedEffect))) return value;
    const choice = new Map<number, boolean>();
    for (const [pos, collapsed] of value.choice) choice.set(tr.docChanged ? tr.changes.mapPos(pos, 1) : pos, collapsed);
    for (const effect of effects) choice.set(effect.value.pos, effect.value.collapsed);
    return compute(tr.state, choice);
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.decorations),
    EditorView.atomicRanges.of((view) => view.state.field(field).atomic),
  ],
});

/** Whether the toggle whose marker line starts at `from` is collapsed right now. */
export function isToggleCollapsed(state: EditorState, from: number): boolean {
  return state.field(toggleField, false)?.blocks.find((b) => b.from === from)?.collapsed ?? false;
}

export function toggleSignature(state: EditorState): string {
  return state.field(toggleField, false)?.signature ?? EMPTY.signature;
}

/** Flip the toggle starting at `from`; a caret inside the part being hidden moves to the title. */
export function toggleFoldAt(view: EditorView, from: number): void {
  const block = view.state.field(toggleField, false)?.blocks.find((b) => b.from === from);
  if (!block || block.bodyFrom > block.to) return;
  const collapsed = !block.collapsed;
  const inside = (p: number) => p >= block.bodyFrom && p <= block.to;
  const move = collapsed && view.state.selection.ranges.some((r) => inside(r.anchor) || inside(r.head));
  view.dispatch({
    effects: setToggleCollapsed.of({ pos: from, collapsed }),
    selection: move ? EditorSelection.cursor(block.headTo) : undefined,
  });
  view.requestMeasure();
}

registerToggleFolder(toggleFoldAt);
