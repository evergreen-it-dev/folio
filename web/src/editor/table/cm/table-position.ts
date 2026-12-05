/**
 * Where each table widget sits in the document, kept by the adapter (stage 4,
 * step 8).
 *
 * A widget's DOM carries no position of its own, and asking CodeMirror
 * (`view.posAtDOM`) is illegal while an update is running. So the position is
 * written down where it is known and carried through every change after that:
 *
 *  - `toDOM` / `updateDOM` record the `from` of the decoration the widget was
 *    built for. CodeMirror calls `updateDOM` on the widget of the NEW decoration
 *    set, so the number is in the new document's coordinates, also when the DOM
 *    is reused for a different table (an eq-different widget in the same slot).
 *  - A widget CodeMirror keeps as it is (`eq`) gets no call at all; its record
 *    is mapped through `update.changes` by `tablePositions`, which runs before
 *    the view's DOM is touched, so `updateDOM` and `destroy` already see the
 *    mapped value.
 *
 * The record lives in a WeakMap keyed by the widget element: nothing to clean up.
 */
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';

const positions = new WeakMap<HTMLElement, number>();
const ends = new WeakMap<HTMLElement, number>();
/** Widgets whose whole table was deleted by the change being applied (see `wasReplaced`). */
const replaced = new WeakSet<HTMLElement>();

/** Called by the widget with the start and end of the table it was built for. */
export function recordTablePosition(wrap: HTMLElement, from: number | undefined, to?: number): void {
  if (from !== undefined) positions.set(wrap, from);
  if (to !== undefined) ends.set(wrap, to);
}

/**
 * True when the update in progress deleted the whole range this widget drew: the
 * table it shows is gone, and an element CodeMirror hands to another table
 * (`updateDOM`) must not be taken for the same table.
 */
export function wasReplaced(wrap: HTMLElement): boolean {
  return replaced.has(wrap);
}

/** Called once the update is over: the marks belong to one update only. */
export function forgetReplacedTables(view: EditorView): void {
  for (const wrap of view.dom.querySelectorAll<HTMLElement>('.cm-md-table-widget')) replaced.delete(wrap);
}

/** The recorded position, or undefined when this element never got one. */
export function recordedTablePosition(wrap: HTMLElement): number | undefined {
  return positions.get(wrap);
}

/**
 * Carries every mounted table's position through a document change. Plugins
 * update ahead of the document view, so the elements queried here are still the
 * ones the changes apply to. A change that rewrites the table itself lands the
 * mapped value somewhere meaningless, but then the widget is re-rendered by
 * `updateDOM` in the same update and records the true one.
 */
export const tablePositions = ViewPlugin.fromClass(
  class {
    update(update: ViewUpdate): void {
      if (!update.docChanged) return;
      for (const wrap of update.view.dom.querySelectorAll<HTMLElement>('.cm-md-table-widget')) {
        const at = positions.get(wrap);
        if (at === undefined) continue;
        const end = ends.get(wrap);
        if (end !== undefined) {
          let gone = false;
          update.changes.iterChanges((fromA, toA, fromB, toB) => {
            // Deleted outright. A change that takes the range AND writes a table in its
            // place is an edit of this table (a rewrite arrives as one such change).
            if (toB === fromB && toA > fromA && fromA <= at && toA >= end) gone = true;
          });
          if (gone) replaced.add(wrap);
          ends.set(wrap, update.changes.mapPos(end, -1));
        }
        positions.set(wrap, update.changes.mapPos(at, 1));
      }
    }
  },
);
