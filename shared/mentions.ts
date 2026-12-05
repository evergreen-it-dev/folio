/**
 * `@mention` token rules shared by the editor (`web/src/editor/mentions.ts`)
 * and reading mode (`web/src/markdown/mentions.ts`). Pure TS: no DOM, no React,
 * no CodeMirror. How a document is walked (text of a CodeMirror document vs the
 * text nodes of a hast tree) and what is skipped (code) stays with the callers;
 * this file only decides where a token starts and ends.
 */

/** Handle length bounds, mirroring `usernameSchema` in contracts.ts. */
export const MIN_HANDLE = 2;
export const MAX_HANDLE = 32;

/**
 * What may *not* sit in front of an `@` for it to open a mention: letters and
 * digits (mid-word), and the characters an e-mail address is made of — with
 * `a@b`, `team.lead@folio.dev` and `x-1@y` all landing on the same rule. Line
 * start, a space or ordinary punctuation (`(@ann)`, `«@ann»`) all pass.
 */
export const BLOCKED_BEFORE = /[\p{L}\p{N}_@.+-]/u;

/** Handles as written in text: matched case-insensitively, looked up in lower case. */
const HANDLE_IN_TEXT = /@([A-Za-z0-9][A-Za-z0-9._-]*)/g;

/** `.`/`-`/`_` at the end of a token is sentence punctuation, not the handle. */
const TRAILING_PUNCTUATION = /[._-]+$/;

export interface MentionToken {
  /** Offset of the `@` itself, within the text passed in. */
  from: number;
  /** End of the handle, exclusive. */
  to: number;
  /** The handle without `@`, lower-cased for lookup. */
  handle: string;
}

/**
 * Every `@handle` in `text`. Nothing here decides whether a handle is real —
 * that is the caller's lookup. Works on multi-line text: `BLOCKED_BEFORE` never
 * matches `\n`, so a handle right after one counts as the start of a line.
 */
export function findMentionTokens(text: string): MentionToken[] {
  const tokens: MentionToken[] = [];
  HANDLE_IN_TEXT.lastIndex = 0;
  for (let match = HANDLE_IN_TEXT.exec(text); match; match = HANDLE_IN_TEXT.exec(text)) {
    const at = match.index;
    if (at > 0 && BLOCKED_BEFORE.test(text[at - 1])) continue;
    const handle = match[1].replace(TRAILING_PUNCTUATION, '');
    if (handle.length < MIN_HANDLE || handle.length > MAX_HANDLE) continue;
    tokens.push({ from: at, to: at + 1 + handle.length, handle: handle.toLowerCase() });
  }
  return tokens;
}
