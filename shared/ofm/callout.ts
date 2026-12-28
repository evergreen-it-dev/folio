import { PALETTE_TOKENS, resolvePaletteToken, type PaletteToken } from '../palette.js';

/**
 * Callouts — `> [!type]`, `> [!type]+` / `-` (fold), `> [!type] Title`, any
 * type, any case, nested — the ONE grammar and type table (Obsidian vault
 * compatibility, wave 2), and the one place GitHub's five alerts
 * (`> [!NOTE]` ...) are folded into the same component.
 *
 * Every callout has a TYPE (what the author wrote, lowercased: `info`, `faq`,
 * `my-custom`) and a KIND (one of the five looks Folio draws: note, tip,
 * important, warning, caution). Anything unknown is a note, as in Obsidian.
 * Where Obsidian aliases collide with GitHub's names (`important` is a `tip`
 * there, `caution` a `warning`), the five GitHub names keep their own look.
 */


/** The callout colours are the shared palette (shared/palette.ts), in its order. */
export const CALLOUT_COLORS = PALETTE_TOKENS;
export type CalloutColor = PaletteToken;

export const CALLOUT_KINDS = ['note', 'tip', 'important', 'warning', 'caution'] as const;
export type CalloutKind = (typeof CALLOUT_KINDS)[number];

const KIND_OF_TYPE: Record<string, CalloutKind> = {
  note: 'note', info: 'note', todo: 'note', example: 'note', abstract: 'note', summary: 'note', tldr: 'note',
  question: 'note', help: 'note', faq: 'note', quote: 'note', cite: 'note',
  tip: 'tip', hint: 'tip', success: 'tip', check: 'tip', done: 'tip',
  important: 'important',
  warning: 'warning', attention: 'warning',
  caution: 'caution', danger: 'caution', error: 'caution', failure: 'caution', fail: 'caution', missing: 'caution', bug: 'caution',
};

/** How a callout of this type looks. Unknown types are notes. */
export function calloutKind(type: string): CalloutKind {
  const name = type.toLowerCase();
  return Object.hasOwn(KIND_OF_TYPE, name) ? KIND_OF_TYPE[name] : 'note';
}

/** Types that have a translated name (the `alerts.<type>` keys of the markdown i18n bundle); the rest are shown as typed. */
export const NAMED_CALLOUT_TYPES = [
  'note', 'tip', 'important', 'warning', 'caution',
  'info', 'todo', 'abstract', 'success', 'question', 'failure', 'danger', 'bug', 'example', 'quote', 'toggle',
] as const;

export function hasCalloutName(type: string): boolean {
  return (NAMED_CALLOUT_TYPES as readonly string[]).includes(type.toLowerCase());
}

/** `my-custom` -> `My-custom`: the heading of a callout whose type has no translated name. */
export function capitalizeType(type: string): string {
  return type ? type[0].toUpperCase() + type.slice(1) : type;
}

/** The neutral collapsible block (`> [!toggle]- Title`): no colour, no icon, always foldable. */
export const TOGGLE_TYPE = 'toggle';

export type CalloutFold = '+' | '-';

export interface CalloutMarker {
  /** What the author wrote between `[!` and `]`, lowercased. */
  type: string;
  /** `+` = foldable, open; `-` = foldable, closed; null = not foldable. */
  fold: CalloutFold | null;
  /** The custom icon (`[!note|🚀]`): a single emoji grapheme, or null. */
  emoji: string | null;
  /** The custom colour (`[!note|purple]`): a status palette token, or null. */
  color: CalloutColor | null;
  /** Length of `[!type|meta]` plus the fold sign. */
  length: number;
}

/**
 * Callout metadata is what Obsidian puts after a `|` in the marker (`[!note|wide]`). Folio reads two pieces
 * of it, each optional and in any order: an emoji (the icon) and a palette colour. Every other piece is
 * someone else's (Obsidian themes, snippets): ignored here, but kept verbatim when the marker is rewritten.
 */
const SEGMENTER = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const EMOJI_RE = /^(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}[\p{Extended_Pictographic}\uFE0F\u200D\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}]*)$/u;

/** True for exactly one emoji grapheme (a flag, a keycap, a ZWJ sequence), nothing else. */
export function isSingleEmoji(piece: string): boolean {
  if (!piece || !EMOJI_RE.test(piece)) return false;
  if (!SEGMENTER) return true;
  let count = 0;
  for (const _ of SEGMENTER.segment(piece)) if (++count > 1) return false;
  return true;
}

/** `purple` / `Gray` -> the palette token; anything else null. */
export function parseCalloutColor(piece: string): CalloutColor | null {
  return resolvePaletteToken(piece);
}

type MetaPiece = { raw: string; emoji?: string; color?: CalloutColor };

function classifyMeta(meta: string): MetaPiece[] {
  // `meta` is the text between the type word and `]`: '' or '|a|b'.
  if (!meta) return [];
  return meta
    .slice(1)
    .split('|')
    .map((raw): MetaPiece => {
      const piece = raw.trim();
      if (isSingleEmoji(piece)) return { raw, emoji: piece };
      const color = parseCalloutColor(piece);
      return color ? { raw, color } : { raw };
    });
}

/** Reads the emoji and colour out of a marker's metadata; the first of each wins. */
export function parseCalloutMeta(meta: string): { emoji: string | null; color: CalloutColor | null } {
  let emoji: string | null = null;
  let color: CalloutColor | null = null;
  for (const piece of classifyMeta(meta)) {
    if (piece.emoji && !emoji) emoji = piece.emoji;
    if (piece.color && !color) color = piece.color;
  }
  return { emoji, color };
}

/**
 * The metadata text (`|🚀|purple`, '' when empty) with the emoji and the colour replaced: `undefined` keeps
 * what is there, `null` removes it. Pieces that are neither (Obsidian's own) are kept verbatim, after ours.
 */
export function rewriteCalloutMeta(meta: string, patch: { emoji?: string | null; color?: CalloutColor | null }): string {
  const current = parseCalloutMeta(meta);
  const emoji = patch.emoji === undefined ? current.emoji : patch.emoji;
  // An untouched colour keeps the token as written (`gray` stays `gray`).
  const written = classifyMeta(meta).find((piece) => piece.color)?.raw.trim();
  const color = patch.color === undefined ? (written ?? current.color) : patch.color;
  const rest = classifyMeta(meta).filter((piece) => !piece.emoji && !piece.color).map((piece) => piece.raw);
  const pieces = [...(emoji ? [emoji] : []), ...(color ? [color] : []), ...rest];
  return pieces.map((piece) => `|${piece}`).join('');
}

/** `[!type|meta]` at the start of a line: type word, then the raw metadata (with its leading `|`). */
export const CALLOUT_HEAD_RE = /^\[!([A-Za-z0-9_-]+)((?:\|[^\]\n|]*)*)\]/;

// The marker must stand at the very start of the quote's text and be followed by a blank, the end of the line or the end of the text.
const MARKER_RE = /^\[!([A-Za-z0-9_-]+)((?:\|[^\]\n|]*)*)\]([+-])?(?=[ \t\n\u00a0]|$)/;

/** Recognizes a callout marker at the very start of `text` (the first text of a quote), or null. */
export function matchCalloutMarker(text: string): CalloutMarker | null {
  const m = MARKER_RE.exec(text);
  if (!m) return null;
  return { type: m[1].toLowerCase(), fold: (m[3] as CalloutFold | undefined) ?? null, ...parseCalloutMeta(m[2]), length: m[0].length };
}

export interface CalloutLine extends CalloutMarker {
  /** The title typed after the marker on the same line; '' when none. */
  title: string;
  /** Offset of the title in the line text (after the quote prefix was cut), or -1. */
  titleFrom: number;
}

/** A callout's first line as the editor sees it: `text` is the line after the `>` prefix. */
export function matchCalloutLine(text: string): CalloutLine | null {
  const marker = matchCalloutMarker(text);
  if (!marker) return null;
  const rest = text.slice(marker.length);
  const title = rest.trim();
  const titleFrom = title ? marker.length + (rest.length - rest.trimStart().length) : -1;
  return { ...marker, title, titleFrom };
}
