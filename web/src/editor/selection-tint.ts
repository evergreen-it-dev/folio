/**
 * CodeMirror draws the selection in a layer BEHIND the text, so an opaque
 * inline background — a highlight (`==x==`, `<mark>`), a comment's underline
 * tint — painted over it and a selected highlighted word looked unselected.
 * This marks every non-empty selection range with an innermost (lowest
 * precedence) span; CSS tints it only inside those backgrounds.
 *
 * A block widget (a table grid, a diagram, an image…) inside a selection is
 * opaque too, and since a selection that merely crosses it no longer opens its
 * markdown (`revealsBlock`, live-decorations.ts) it needs a look of its own:
 * `data-selected` on the widget, tinted in editor.css.
 */
import { Prec, type Extension } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';

const tint = Decoration.mark({ class: 'cm-sel-tint' });

function build(view: EditorView): DecorationSet {
  const ranges = view.state.selection.ranges.filter((r) => !r.empty).map((r) => tint.range(r.from, r.to));
  return Decoration.set(ranges, true);
}

/** Block widgets whose start lies inside a non-empty selection range get `data-selected`. */
const blockTint = ViewPlugin.fromClass(
  class {
    constructor(view: EditorView) {
      this.schedule(view);
    }
    update(update: ViewUpdate) {
      if (update.selectionSet || update.docChanged || update.viewportChanged) this.schedule(update.view);
    }
    schedule(view: EditorView) {
      view.requestMeasure({
        key: blockTint,
        read: () => {
          const ranges = view.state.selection.ranges.filter((r) => !r.empty);
          return Array.from(view.contentDOM.querySelectorAll<HTMLElement>('.cm-md-block')).map((el) => {
            if (ranges.length === 0) return { el, on: false };
            let pos: number | null = null;
            try {
              pos = view.posAtDOM(el);
            } catch {
              pos = null;
            }
            return { el, on: pos !== null && ranges.some((r) => r.from <= pos! && pos! < r.to) };
          });
        },
        write: (marks) => {
          for (const { el, on } of marks) {
            if (on) el.dataset.selected = '';
            else delete el.dataset.selected;
          }
        },
      });
    }
  },
);

export const selectionTint: Extension = [
  blockTint,
  Prec.lowest(
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        constructor(view: EditorView) {
          this.decorations = build(view);
        }
        update(update: ViewUpdate) {
          if (update.selectionSet || update.docChanged) this.decorations = build(update.view);
        }
      },
      { decorations: (plugin) => plugin.decorations },
    ),
  ),
];
