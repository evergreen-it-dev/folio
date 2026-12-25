/**
 * The CodeMirror side of `TableHost`: every call the table widget makes on the
 * editor ends here. Nothing is cached from the view's state, so a widget that
 * outlives a reconfigure still reads the current facets; the host itself is
 * one object per view (WeakMap), so identity checks across calls hold.
 */
import { syntaxTree } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';
import { redo, undo, undoFacet } from '../../collab/undo';
import { commentsBridge } from '../../comment-highlights';
import { emojiFavouritesFacet } from '../../emoji-complete';
import { revealSource } from '../../editor-services';
import { tableRangeAt } from '../../live-decorations';
import { isLive, pageContextFacet } from '../../live-preview';
import { showToast } from '../../toast';
import { flag } from '../../../flags';
import { assetLinkTarget, chooseImageFiles, uploadAsset } from '../../uploads';
import type { TableHost } from '../host';
import { recordedTablePosition, wasReplaced } from './table-position';

/** Every scroll container between the editor's content and the page. */
function scrollers(view: EditorView): HTMLElement[] {
  const out: HTMLElement[] = [];
  const start: HTMLElement | undefined = view.scrollDOM ?? view.dom;
  for (let node: HTMLElement | null = start ?? null; node; node = node.parentElement) {
    if (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth) out.push(node);
    if (node === node.ownerDocument.body) break;
  }
  return out;
}

/**
 * Hold the viewport still across a structural edit, and give it back afterwards.
 *
 * Inserting a row replaces the WHOLE table block, which throws away the height
 * CodeMirror had measured for it, and the transaction carries no selection
 * change to anchor the update on. When CodeMirror has no anchor it can trust it
 * falls back to pinning the scroller to `scrollHeight` — see ViewState.update
 * and EditorView.measure in @codemirror/view, `scrollAnchorPos < 0` ⇒
 * `scroll.scrollTop = scroll.scrollHeight`. That is the "the page jumped to the
 * bottom" the owner reported, and nothing about pressing `+` should move the
 * view at all. The scroll offsets are restored after the dispatch, again on the
 * next measure, and once more on the next frame — CodeMirror compensates
 * asynchronously and the last word has to be ours.
 */
function holdViewport(view: EditorView): () => void {
  const saved = scrollers(view).map((dom) => ({ dom, top: dom.scrollTop, left: dom.scrollLeft }));
  const win = view.dom?.ownerDocument?.defaultView ?? null;
  const pageX = win?.scrollX ?? 0;
  const pageY = win?.scrollY ?? 0;

  const restore = () => {
    for (const { dom, top, left } of saved) {
      if (dom.scrollTop !== top) dom.scrollTop = top;
      if (dom.scrollLeft !== left) dom.scrollLeft = left;
    }
    if (win && (win.scrollX !== pageX || win.scrollY !== pageY)) win.scrollTo(pageX, pageY);
  };

  return () => {
    restore();
    view.requestMeasure?.({ read: () => null, write: restore });
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
  };
}

const hosts = new WeakMap<EditorView, TableHost>();

export function cmTableHost(view: EditorView): TableHost {
  let host = hosts.get(view);
  if (host) return host;
  host = {
    get readOnly() {
      return view.state.readOnly;
    },
    isLive: () => isLive(view.state),
    flag,
    isAlive: () => view.dom.isConnected,
    get returnFocusTo() {
      return view.contentDOM;
    },

    pageContext: () => view.state.facet(pageContextFacet),
    emojiFavourites: () => view.state.facet(emojiFavouritesFacet),
    comments: () => view.state.facet(commentsBridge),

    widgets: () => [...view.dom.querySelectorAll<HTMLElement>('.cm-md-table-widget')],
    positionOf(wrap) {
      // The adapter's own record, carried through every change (`table-position.ts`);
      // a node that is detached, or never got one, is for `posAtDOM` to refuse or answer.
      const recorded = wrap.isConnected ? recordedTablePosition(wrap) : undefined;
      return recorded ?? view.posAtDOM(wrap);
    },
    wasReplaced,
    readTable(at) {
      const range = tableRangeAt(view.state.doc, syntaxTree(view.state), at);
      if (!range) return null;
      return { from: range.from, to: range.to, prefix: range.prefix, text: view.state.doc.sliceString(range.from, range.to) };
    },
    tableIndexAt(at) {
      let index = 0;
      syntaxTree(view.state).iterate({
        enter: (node) => {
          if (node.name === 'Table' && node.from < at) index++;
        },
      });
      return index;
    },
    docText: () => view.state.doc.toString(),

    write: (changes) => view.dispatch({ changes }),
    joinUndo(run) {
      const manager = view.state.facet(undoFacet)?.undoManager;
      if (!manager || manager.undoStack.length === 0) return run();
      // Yjs adds a change to the last step when it comes within `captureTimeout` of the previous one.
      const timeout = manager.captureTimeout;
      manager.captureTimeout = Infinity;
      try {
        run();
      } finally {
        manager.captureTimeout = timeout;
      }
    },
    holdViewport: () => holdViewport(view),
    toast: (message, action) => showToast(view, message, action),
    revealSource: (wrap) => revealSource(view, wrap),

    focus: () => view.focus(),
    undo: () => void undo(view),
    redo: () => void redo(view),
    placeCaretBelow(wrap) {
      if (view.state.readOnly || !wrap.isConnected) return;
      let at: number;
      try {
        at = host!.positionOf(wrap);
      } catch {
        return;
      }
      const range = tableRangeAt(view.state.doc, syntaxTree(view.state), at);
      if (!range || range.to + 1 > view.state.doc.length) return;
      const target = range.to + 1;
      // Only a blank line: a caret on an image, a fence, a heading or another table would draw it as source.
      if (view.state.doc.lineAt(target).text.trim() !== '') return;
      const { anchor, head } = view.state.selection.main;
      if (anchor === target && head === target) return;
      view.dispatch({ selection: { anchor: target } });
    },

    chooseImages: (onPicked, onCancel) => chooseImageFiles(view, onPicked, onCancel),
    uploader() {
      const { space, pagePath, pageId } = view.state.facet(pageContextFacet);
      return async (file) => assetLinkTarget(await uploadAsset(space, file, pageId), pagePath);
    },
  };
  hosts.set(view, host);
  return host;
}
