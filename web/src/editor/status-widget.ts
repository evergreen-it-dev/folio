/**
 * The status tag in the live editor: `:status[Selected]{color=green}` drawn as a
 * badge, a popover to edit it, and the commands that insert one.
 *
 * Same contract as every widget here (widgets.tsx): the widget owns no state.
 * The document text is the only truth, the badge stands in for it, and every
 * edit — a typed letter, a swatch — is a plain `view.dispatch` that the Yjs
 * binding turns into a CRDT update, so the popover, source mode and remote
 * peers can never disagree.
 *
 * The syntax and its escaping rules are shared/status.ts; the parser that
 * finds the tag in the editor is status-syntax.ts; the stylesheet that paints
 * the badge (reading mode uses it too) is markdown/status.css.
 */
import { EditorView, WidgetType } from '@codemirror/view';
import {
  cleanStatusLabel,
  parseStatusAt,
  serializeStatus,
  statusClassNames,
  type StatusColor,
} from '@shared/status';
import { clipboardHtml } from './copy-html';
import { statusTarget } from './format';
import { visibleBlocks } from './visible-text';
import { t } from './i18n';
import { openStatusEditor } from './status-editor';
import { pageContextFacet } from './live-preview';

/* ----------------------------------------------------------------- widget -- */

/** True when the user can change the document (not a viewer, not a read-only share). */
function isEditable(view: EditorView): boolean {
  return !view.state.readOnly && view.state.facet(EditorView.editable);
}

/** The tag that starts at `pos`, as `{ from, to, raw }`, or null when none does. */
function tagAt(view: EditorView, pos: number): { from: number; to: number; raw: string } | null {
  const doc = view.state.doc;
  const text = doc.sliceString(pos, Math.min(doc.length, pos + 400));
  const parsed = parseStatusAt(text);
  return parsed ? { from: pos, to: pos + parsed.length, raw: text.slice(0, parsed.length) } : null;
}

/**
 * The badge. `lang` is not used to build the DOM (the label is the author's
 * own text) — it is here so `eq()` sees a language switch and the aria-label
 * is rebuilt in the new language.
 */
export class StatusWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly color: StatusColor,
    readonly lang: string,
  ) {
    super();
  }

  eq(other: StatusWidget): boolean {
    return other.label === this.label && other.color === this.color && other.lang === this.lang;
  }

  toDOM(view: EditorView): HTMLElement {
    const dom = document.createElement('span');
    dom.className = `cm-md-status ${statusClassNames(this.color).join(' ')}`;
    dom.textContent = this.label;
    dom.setAttribute('role', 'button');
    dom.setAttribute('aria-haspopup', 'dialog');
    dom.setAttribute('aria-label', `${t('statusTag.edit')}: ${this.label}`);
    dom.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      // Whether or not it can be edited, the press is the badge's own: leaving
      // it to the editor would drop the caret beside it and scroll the page.
      event.preventDefault();
      if (!isEditable(view)) return;
      const tag = tagAt(view, view.posAtDOM(dom));
      if (tag) openStatusPopover(view, tag.from);
    });
    return dom;
  }

  /** The badge handles its own press (above); the editor must not also act on it. */
  ignoreEvent(): boolean {
    return true;
  }
}

/* ---------------------------------------------------------------- popover -- */

/**
 * Opens the edit popover for the tag that starts at `from`: the shared editor
 * (status-editor.ts) over the document. Edits are plain `view.dispatch`es.
 */
export function openStatusPopover(view: EditorView, from: number): void {
  const initial = tagAt(view, from);
  if (!initial) return;

  const locate = (raw: string, at: number): { from: number; to: number } | null => {
    const doc = view.state.doc;
    if (doc.sliceString(at, at + raw.length) === raw) return { from: at, to: at + raw.length };
    // Shifted by someone else's edit: look for the same text on its line, then anywhere.
    const line = doc.lineAt(Math.min(at, doc.length));
    const inLine = line.text.indexOf(raw);
    if (inLine >= 0) return { from: line.from + inLine, to: line.from + inLine + raw.length };
    const anywhere = doc.toString().indexOf(raw);
    return anywhere >= 0 ? { from: anywhere, to: anywhere + raw.length } : null;
  };

  openStatusEditor(
    {
      locate,
      replace: (range, next) => view.dispatch({ changes: { from: range.from, to: range.to, insert: next }, userEvent: 'input.status' }),
      remove: (range) => view.dispatch({ changes: { from: range.from, to: range.to }, userEvent: 'delete.status' }),
      /** The badge on screen, else the text position — whichever the editor can tell us. */
      anchorRect(at) {
        for (const badge of view.contentDOM.querySelectorAll<HTMLElement>('.cm-md-status')) {
          try {
            if (view.posAtDOM(badge) === at) return badge.getBoundingClientRect();
          } catch {
            /* a badge being torn down */
          }
        }
        const coords = view.coordsAtPos(at);
        return coords ? { left: coords.left, top: coords.top, bottom: coords.bottom } : null;
      },
      editable: () => isEditable(view),
      copyHtml: (raw) => clipboardHtml(raw, view.state.facet(pageContextFacet)),
      closed({ refocus, range, cutAt }) {
        if (!refocus) return;
        view.focus();
        if (range) view.dispatch({ selection: { anchor: range.to } });
        if (cutAt !== null && cutAt <= view.state.doc.length) view.dispatch({ selection: { anchor: cutAt } });
      },
    },
    initial.raw,
    initial.from,
  );
}

/* ------------------------------------------------------------ insertion -- */

/**
 * Wraps the selection in a status tag, or drops a `STATUS` tag at the caret,
 * and opens the popover on it. `from`/`to` default to the main selection; the
 * slash menu passes the range of its trigger text instead.
 *
 * Selected text becomes the label (line breaks collapsed — a badge is one
 * line). The caret ends up just after the tag, so closing the popover leaves
 * the author typing where they were.
 */
export function insertStatus(view: EditorView, from?: number, to?: number): boolean {
  if (!isEditable(view)) return false;
  const range = view.state.selection.main;
  // Padding stays outside the tag, like every other inline format; a selection
  // of nothing but blanks has nothing to tag.
  const rawFrom = from ?? range.from;
  const rawTo = to ?? range.to;
  // The badge never takes a line's hidden marker (`## `, `- `, `> [!NOTE] `)
  // with it — a triple-clicked heading became `:status[## Heading]`, a
  // paragraph showing its `##` — nor a block that cannot hold one: across a
  // paragraph and a table, one badge swallowed the table's markdown. One badge
  // per prose block, on its visible text.
  const spans = rawFrom < rawTo ? visibleBlocks(view.state, rawFrom, rawTo) : [{ from: rawFrom, to: rawTo }];
  if (spans.length === 0) return false;
  const changes: { from: number; to: number; insert: string }[] = [];
  for (const span of spans) {
    const picked = view.state.doc.sliceString(span.from, span.to);
    if (picked !== '' && !/\S/.test(picked)) continue;
    // The span the selection covers or crosses (`==word==`, `**x**`, a badge)
    // is taken whole, markers and all — see `statusTarget` in format.ts. Offsets
    // are worked out on the touched lines only, so a long page costs nothing.
    const first = view.state.doc.lineAt(span.from);
    const last = view.state.doc.lineAt(span.to);
    const window = view.state.doc.sliceString(first.from, last.to);
    let start = span.from;
    let end = span.to;
    let selected = '';
    if (picked !== '') {
      const target = statusTarget(window, span.from - first.from, span.to - first.from);
      start = first.from + target.from;
      end = first.from + target.to;
      selected = cleanStatusLabel(target.label);
    }
    const label = selected || t('statusTag.defaultText');
    // `::status[…]` (right after a colon, «Owner:») is no badge to Reading at all.
    const glue = start > 0 && view.state.doc.sliceString(start - 1, start) === ':' ? ' ' : '';
    changes.push({ from: start, to: end, insert: glue + serializeStatus(label, 'grey') });
  }
  if (changes.length === 0) return false;
  const set = view.state.changes(changes);
  const firstChange = changes[0];
  const start = set.mapPos(firstChange.from, -1);
  const glue = firstChange.insert.startsWith(' ') ? ' ' : '';
  view.dispatch({
    changes: set,
    selection: { anchor: start + firstChange.insert.length },
    scrollIntoView: true,
    userEvent: 'input.status',
  });
  view.focus();
  openStatusPopover(view, start + glue.length);
  return true;
}
