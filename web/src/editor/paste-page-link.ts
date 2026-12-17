/**
 * Pasting the app's own page URL (what the sidebar's "Copy link" puts on the
 * clipboard: `${origin}/s/<space>/p/<id>`) writes a link that reads as the
 * page title, the way Confluence and Notion do, instead of a naked address.
 *
 * Reading mode already shows such a URL as a title (markdown/folioLinks.ts);
 * this is the editor half. The link written is ordinary markdown, identical in
 * live and source mode and inside a table cell:
 *
 *  - a page of the SAME space whose path the page index knows gets the same
 *    shape the `[[` picker writes (wikilink.ts): `[Title](../relative/path.md)`.
 *    It survives a domain change and a move of the instance, and is what every
 *    other tool that reads the files understands.
 *  - any other page of this instance (another space, or a path not found)
 *    keeps the absolute URL as target: `[Title](https://host/s/x/p/id)`.
 *
 * The title may not be known yet (index not loaded). The paste is never held:
 * the bare URL goes in at once, as a plain paste would, and when the title
 * arrives (at most `RESOLVE_TIMEOUT_MS`) that very range is replaced by the
 * link, provided it still reads exactly as the URL. Without a title the bare
 * URL simply stays. The upgrade is its own undo step.
 *
 * Selection + URL stays paste-link.ts's job (it links the selected words).
 */
import { EditorSelection, StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { pastedUrl } from './format';
import { pageContextFacet } from './live-preview';
import { surroundings } from './paste-link';
import { pageRefOf, knownPageLink, resolvePageLink } from './page-link';

// The lookups moved to `page-link.ts`; everything is still importable from here.
export * from './page-link';

/** Whether a paste of `url` at the (empty) caret of `state` may become a page link. */
export function mayLinkAtCaret(state: EditorState): boolean {
  const range = state.selection.main;
  if (state.selection.ranges.length !== 1 || !range.empty || state.readOnly) return false;
  const before = surroundings(state, range.head, -1);
  const after = surroundings(state, range.head, 1);
  return !before.plain && !after.plain;
}

function inTableAtCaret(state: EditorState): boolean {
  const pos = state.selection.main.head;
  return surroundings(state, pos, -1).inTable || surroundings(state, pos, 1).inTable;
}

/**
 * Bare URLs inserted by a paste whose title was not known yet, waiting to be
 * upgraded. The positions ride along every later change of the document, so the
 * upgrade lands on the same text however much was typed in the meantime.
 */
interface Pending {
  id: number;
  from: number;
  to: number;
  url: string;
}

const addPending = StateEffect.define<Pending>();
const dropPending = StateEffect.define<number>();

const pendingField = StateField.define<Pending[]>({
  create: () => [],
  update(value, tr) {
    let next = value;
    if (tr.docChanged) {
      next = next
        .map((p) => ({ ...p, from: tr.changes.mapPos(p.from, 1), to: tr.changes.mapPos(p.to, -1) }))
        .filter((p) => p.to > p.from);
    }
    for (const effect of tr.effects) {
      if (effect.is(addPending)) next = [...next, effect.value];
      else if (effect.is(dropPending)) next = next.filter((p) => p.id !== effect.value);
    }
    return next;
  },
});

let nextId = 1;

/**
 * Replace the pending bare URL with the link, but only while the text there is
 * still exactly the URL. Its own undo step: one undo gives the bare URL back
 * (the person may prefer it), a second removes the paste.
 */
function upgrade(view: EditorView, id: number, markdown: string | null): void {
  if (!view.dom.isConnected) return;
  const pending = view.state.field(pendingField, false)?.find((p) => p.id === id);
  if (!pending) return;
  const effects = [dropPending.of(id)];
  if (markdown && view.state.doc.sliceString(pending.from, pending.to) === pending.url) {
    const head = view.state.selection.main.head;
    const selection =
      head === pending.to ? EditorSelection.cursor(pending.from + markdown.length) : undefined;
    view.dispatch({
      changes: { from: pending.from, to: pending.to, insert: markdown },
      selection,
      effects,
      annotations: isolateHistory.of('full'),
      userEvent: 'input.paste',
    });
  } else {
    view.dispatch({ effects });
  }
}

export const pastePageLink: Extension = [
  pendingField,
  EditorView.domEventHandlers({
    paste(event, view) {
      const data = event.clipboardData;
      if (!data || (data.files && data.files.length > 0)) return false;
      const url = pastedUrl(data.getData('text/plain') ?? '');
      const ref = url ? pageRefOf(url) : null;
      if (!url || !ref) return false;
      if (!mayLinkAtCaret(view.state)) return false;

      const ctx = view.state.facet(pageContextFacet);
      const table = inTableAtCaret(view.state);
      event.preventDefault();

      const range = view.state.selection.main;
      const known = knownPageLink(ref, url, ctx, table);
      const text = known ?? url;
      const id = nextId++;
      view.dispatch({
        changes: { from: range.from, to: range.to, insert: text },
        selection: EditorSelection.cursor(range.from + text.length),
        effects: known ? [] : [addPending.of({ id, from: range.from, to: range.from + url.length, url })],
        scrollIntoView: true,
        userEvent: 'input.paste',
      });
      // Never held: the URL is already in. The title upgrades it when it arrives.
      if (!known) void resolvePageLink(url, ctx, table).then((md) => upgrade(view, id, md));
      return true;
    },
  }),
];
