/**
 * CodeMirror draws selections behind opaque highlights, comments and TODOs.
 * Nest the tint inside each mark at the highest precedence so a partial
 * selection keeps one set of padding around the whole label.
 *
 * Tables and images use data-selected for their own highlight and keep
 * their Markdown folded during selection.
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
  Prec.highest(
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
