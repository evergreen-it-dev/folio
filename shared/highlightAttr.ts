/**
 * The ONE grammar of the colour attribute after a closing highlight marker:
 * `==text=={.green}`. Dependency-free on purpose — the reading pipeline
 * (shared/highlight.ts), the editor's Lezer extension, the toolbar's run
 * scanner, the live decorations and the table-cell tokenizer all import it,
 * and none of them may drag unified/hast/CodeMirror along.
 *
 * The name is deliberately permissive (letters, digits, `_`, `-`, any case):
 * an unknown word is still consumed as the attribute and renders in the
 * default colour; whether a name is a palette colour is decided separately by
 * `resolvePaletteToken` (shared/palette.ts), which also ignores case.
 */

/** The name part, as a regex source fragment (no groups). */
export const HIGHLIGHT_ATTR_NAME_SOURCE = '[a-zA-Z][a-zA-Z0-9_-]*';

/** The whole attribute as a regex source, with the name captured as group 1. */
export const HIGHLIGHT_ATTR_SOURCE = `\\{\\.(${HIGHLIGHT_ATTR_NAME_SOURCE})\\}`;

/** The attribute anchored to the start of the string tested (the text right after the closing marker). */
export const HIGHLIGHT_ATTR_RE = new RegExp(`^${HIGHLIGHT_ATTR_SOURCE}`);

/** `{.Green}` at the very start of `text` -> its length and name; anything else null. */
export function parseHighlightAttr(text: string): { length: number; name: string } | null {
  const m = HIGHLIGHT_ATTR_RE.exec(text);
  return m ? { length: m[0].length, name: m[1] } : null;
}
