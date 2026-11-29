/**
 * A callout's own look: `> [!note|🚀|purple] Title` — an emoji for the icon and a palette colour (the
 * metadata grammar is shared/ofm/callout.ts). This file holds the two edits the editor makes to that
 * metadata and the small popover that asks for it. Both rewrite ONLY the marker's own text (the type word
 * and what follows it up to `]`), in one transaction, so the fold sign, the title and the body stay.
 */
import type { EditorView } from '@codemirror/view';
import { resolvePaletteToken } from '@shared/palette';
import { CALLOUT_HEAD_RE, parseCalloutMeta, rewriteCalloutMeta, type CalloutColor } from '@shared/ofm/callout';
import { openEmojiPicker } from './emoji-popover';
import { createIcon } from './icons';
import { buildPaletteSwatches } from './palette-swatches';
import type { MenuCustomRow } from './popup-menu';
import { emojiFavouritesFacet } from './emoji-complete';
import { t } from './i18n';

export interface CalloutLook {
  emoji: string | null;
  color: CalloutColor | null;
}

/** The `[!type|meta]` at `markerFrom`, as text on its line, or null when the marker is no longer there. */
function headAt(view: EditorView, markerFrom: number) {
  if (markerFrom < 0 || markerFrom > view.state.doc.length) return null;
  const line = view.state.doc.lineAt(markerFrom);
  const match = CALLOUT_HEAD_RE.exec(line.text.slice(markerFrom - line.from));
  if (!match) return null;
  const typeFrom = markerFrom + 2;
  return { type: match[1], meta: match[2], typeFrom, typeTo: typeFrom + match[1].length, metaTo: typeFrom + match[1].length + match[2].length };
}

/** What the marker at `markerFrom` currently says about emoji and colour. */
export function calloutLookAt(view: EditorView, markerFrom: number): CalloutLook {
  const head = headAt(view, markerFrom);
  return head ? parseCalloutMeta(head.meta) : { emoji: null, color: null };
}

/** Rewrites the emoji and/or colour of the marker at `markerFrom` (`null` removes, `undefined` keeps). */
export function setCalloutLook(view: EditorView, markerFrom: number, patch: { emoji?: string | null; color?: CalloutColor | null }): boolean {
  const head = headAt(view, markerFrom);
  if (!head) return false;
  const meta = rewriteCalloutMeta(head.meta, patch);
  if (meta === head.meta) return true;
  view.dispatch({ changes: { from: head.typeTo, to: head.metaTo, insert: meta }, userEvent: 'input.callout' });
  return true;
}

/** Changes the type word and drops the custom emoji and colour — a plain type is a plain look. Foreign metadata stays. */
export function setCalloutPlainType(view: EditorView, markerFrom: number, kind: string): boolean {
  const head = headAt(view, markerFrom);
  if (!head) return false;
  view.dispatch({
    changes: { from: head.typeFrom, to: head.metaTo, insert: kind + rewriteCalloutMeta(head.meta, { emoji: null, color: null }) },
    userEvent: 'input.callout',
  });
  return true;
}

/**
 * The custom-look rows at the bottom of the callout type menu: an emoji button (the editor's emoji picker; a
 * smiley while there is none) with a small clear ×, and the colour dots with a «default» dot first. A dot
 * writes the marker at once and the menu stays open, so several colours can be tried; the emoji button closes
 * the menu and opens the picker at `pickerAt`. The marker is followed by its start position, which none of
 * these edits move.
 */
export function calloutCustomRow(view: EditorView, markerFrom: number, pickerAt: { x: number; y: number }): MenuCustomRow {
  return {
    kind: 'custom',
    render(host, api) {
      host.className = 'folio-callout-custom';
      host.setAttribute('role', 'group');
      host.setAttribute('aria-label', t('callout.custom'));
      let look = calloutLookAt(view, markerFrom);

      const emojiRow = document.createElement('div');
      emojiRow.className = 'folio-callout-custom__emoji-row';
      const emojiButton = document.createElement('button');
      emojiButton.type = 'button';
      emojiButton.className = 'folio-callout-custom__emoji';
      emojiButton.setAttribute('role', 'menuitem');
      emojiButton.title = t('callout.pickEmoji');
      emojiButton.setAttribute('aria-label', t('callout.pickEmoji'));
      const clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'folio-callout-custom__clear';
      clear.setAttribute('role', 'menuitem');
      clear.textContent = '×';
      clear.title = t('callout.clearEmoji');
      clear.setAttribute('aria-label', t('callout.clearEmoji'));
      emojiRow.append(emojiButton, clear);

      api.register(emojiButton, () => {
        openEmojiPicker({
          x: pickerAt.x,
          y: pickerAt.y,
          favourites: view.state.facet(emojiFavouritesFacet),
          onPick: (emoji) => setCalloutLook(view, markerFrom, { emoji }),
          onClose: () => view.focus(),
        });
      });
      api.register(
        clear,
        () => {
          look = { ...look, emoji: null };
          setCalloutLook(view, markerFrom, { emoji: null });
          paint();
        },
        { keepOpen: true },
      );

      const swatches = buildPaletteSwatches({
        use: 'callout',
        label: t('callout.color'),
        extra: { kind: 'default', label: t('callout.defaultColor'), position: 'start' },
        current: look.color ?? 'none',
        keepOpen: true,
        register: api.register,
        onPick: (choice) => {
          const color = choice === 'none' ? null : choice;
          look = { ...look, color };
          setCalloutLook(view, markerFrom, { color });
          paint();
        },
      });

      const paint = () => {
        emojiButton.replaceChildren();
        if (look.emoji) emojiButton.textContent = look.emoji;
        else emojiButton.appendChild(createIcon('smile'));
        clear.hidden = !look.emoji;
        swatches.setCurrent(look.color ? resolvePaletteToken(look.color) : 'none');
      };

      host.append(emojiRow, swatches.el);
      paint();
    },
  };
}
