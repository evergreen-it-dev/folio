/**
 * Undo and redo for collaborative editing: a Yjs UndoManager that remembers
 * where the cursor was before each change and puts it back afterwards.
 *
 * Adapted from `y-undomanager.js` (and the part of `y-range.js` it needs) in
 * y-codemirror.next 0.3.6, MIT licensed:
 *
 *   The MIT License (MIT)
 *
 *   Copyright (c) 2024
 *     - Kevin Jahns <kevin.jahns@protonmail.com>.
 *
 *   Permission is hereby granted, free of charge, to any person obtaining a copy
 *   of this software and associated documentation files (the "Software"), to deal
 *   in the Software without restriction, including without limitation the rights
 *   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 *   copies of the Software, and to permit persons to whom the Software is
 *   furnished to do so, subject to the following conditions:
 *
 *   The above copyright notice and this permission notice shall be included in all
 *   copies or substantial portions of the Software.
 *
 *   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *   SOFTWARE.
 *
 * Why it is ours: the package hands out only a key layout (`yUndoManagerKeymap`),
 * so the table had to fish the commands out of it by key name. Here `undo` and
 * `redo` are exported commands, and the layout is built from them.
 *
 * What this relies on from y-codemirror.next: the sync facet (it knows the
 * Y.Text and converts positions to and from Yjs relative positions) and the
 * sync annotation (marks the transactions the sync plugin made, so that
 * writing a remote change into the view is not taken for the user moving the
 * cursor). Order matters: this extension must come AFTER the sync plugin,
 * exactly where the package's own undo plugin sits in `yCollab`. The sync
 * plugin's update then runs first, the document change lands in the
 * UndoManager while the selection stored here is still the one from before
 * the change, and only then is the new selection stored.
 */
import type { Extension, StateCommand } from '@codemirror/state';
import { Facet } from '@codemirror/state';
import { EditorView, ViewPlugin, type KeyBinding, type PluginValue, type ViewUpdate } from '@codemirror/view';
import { ySyncAnnotation, ySyncFacet, type YRange, type YSyncConfig } from 'y-codemirror.next';
import type * as Y from 'yjs';

/** The UndoManager a view uses, as a facet value (one per editor state). */
export class UndoConfig {
  constructor(readonly undoManager: Y.UndoManager) {}

  /** Whether a change was undone. */
  undo(): boolean {
    return this.undoManager.undo() != null;
  }

  /** Whether a change was redone. */
  redo(): boolean {
    return this.undoManager.redo() != null;
  }
}

export const undoFacet = Facet.define<UndoConfig, UndoConfig>({
  combine: (inputs) => inputs[inputs.length - 1]!,
});

type StackItemEvent = { stackItem: { meta: Map<unknown, unknown> }; changedParentTypes: Map<unknown, unknown> };

class UndoPluginValue implements PluginValue {
  private readonly undoManager: Y.UndoManager;
  private readonly syncConf: YSyncConfig;
  /** The selection from before the latest change, as Yjs relative positions. */
  private beforeChangeSelection: YRange | null = null;

  private readonly onStackItemAdded = ({ stackItem, changedParentTypes }: StackItemEvent) => {
    // Only store metadata if this type was affected, and never overwrite the
    // selection stored for the first change of a grouped step.
    if (changedParentTypes.has(this.syncConf.ytext) && this.beforeChangeSelection && !stackItem.meta.has(this)) {
      stackItem.meta.set(this, this.beforeChangeSelection);
    }
  };

  private readonly onStackItemPopped = ({ stackItem }: StackItemEvent) => {
    const stored = stackItem.meta.get(this) as YRange | undefined;
    if (!stored) return;
    const selection = this.syncConf.fromYRange(stored);
    this.view.dispatch(
      this.view.state.update({
        selection,
        effects: [EditorView.scrollIntoView(selection)],
      }),
    );
    this.storeSelection();
  };

  constructor(private readonly view: EditorView) {
    this.undoManager = view.state.facet(undoFacet).undoManager;
    this.syncConf = view.state.facet(ySyncFacet);
    this.undoManager.on('stack-item-added', this.onStackItemAdded);
    this.undoManager.on('stack-item-popped', this.onStackItemPopped);
    this.undoManager.addTrackedOrigin(this.syncConf);
  }

  /** Store the selection before the change is applied so undo can restore it. */
  private storeSelection(): void {
    this.beforeChangeSelection = this.syncConf.toYRange(this.view.state.selection.main);
  }

  update(update: ViewUpdate): void {
    if (update.selectionSet && (update.transactions.length === 0 || update.transactions[0]!.annotation(ySyncAnnotation) !== this.syncConf)) {
      this.storeSelection();
    }
  }

  destroy(): void {
    this.undoManager.off('stack-item-added', this.onStackItemAdded);
    this.undoManager.off('stack-item-popped', this.onStackItemPopped);
    this.undoManager.removeTrackedOrigin(this.syncConf);
  }
}

const undoPlugin = ViewPlugin.fromClass(UndoPluginValue);

/** Undo the last change of this editor's own (never a collaborator's). Always claims the key. */
export const undo: StateCommand = ({ state }) => state.facet(undoFacet).undo() || true;

/** Redo the last undone change. Always claims the key. */
export const redo: StateCommand = ({ state }) => state.facet(undoFacet).redo() || true;

/** Ctrl/Cmd-Z, Ctrl/Cmd-Y (Cmd-Shift-Z on a Mac) and Ctrl/Cmd-Shift-Z. */
export const undoKeymap: readonly KeyBinding[] = [
  { key: 'Mod-z', run: undo, preventDefault: true },
  { key: 'Mod-y', mac: 'Mod-Shift-z', run: redo, preventDefault: true },
  { key: 'Mod-Shift-z', run: redo, preventDefault: true },
];

/**
 * The extensions that make a view undoable: the UndoManager facet, the plugin
 * that stores and restores selections, and the browser's own undo and redo
 * (the Edit menu, a swipe gesture) routed to the same commands. Goes after
 * the sync plugin (see the file comment).
 */
export function yjsUndo(undoManager: Y.UndoManager): Extension {
  return [
    undoFacet.of(new UndoConfig(undoManager)),
    undoPlugin,
    EditorView.domEventHandlers({
      beforeinput(event, view) {
        if (event.inputType === 'historyUndo') return undo(view);
        if (event.inputType === 'historyRedo') return redo(view);
        return false;
      },
    }),
  ];
}
