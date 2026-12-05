/**
 * `@handle` for the editor's markdown parser: one leaf node, `Mention`, over
 * the `@` and the handle. Whether the handle belongs to a real person is the
 * caller's lookup, not the parser's: every token the shared rules accept gets
 * a node, known or not.
 *
 * The rules are shared/mentions.ts: this parser runs `findMentionTokens` on the
 * the `@` and the run of handle characters after it and takes
 * the token that starts at the `@` — so the node covers exactly the range the
 * editor's mention decoration and reading mode use. What an `@` may follow
 * (`BLOCKED_BEFORE`) is checked on the character just before it in the text.
 * Inline code, link destinations and bare URLs are consumed by other parsers
 * before this one is asked, so no node appears inside them.
 */
import type { MarkdownConfig } from '@lezer/markdown';
import { findMentionTokens } from '@shared/mentions';

/** The characters a handle may contain after its `@` (`HANDLE_IN_TEXT` in shared/mentions.ts). */
const HANDLE_CHAR = /[A-Za-z0-9._-]/;

export const FolioMention: MarkdownConfig = {
  defineNodes: [{ name: 'Mention' }],
  parseInline: [
    {
      name: 'Mention',
      parse(cx, next, pos) {
        if (next !== 64 /* '@' */) return -1;
        const from = pos - cx.offset;
        const prefix = from > 0 ? cx.text[from - 1] : '';
        // Only the characters a handle is made of: the rest of the blank-delimited word cannot be part of the token,
        // and walking it (with a regex over all of it) is what made a line of `@` quadratic.
        let to = from + 1;
        while (to < cx.text.length && HANDLE_CHAR.test(cx.text[to])) to++;
        const token = findMentionTokens(prefix + cx.text.slice(from, to)).find((t) => t.from === prefix.length);
        if (!token) return -1;
        return cx.addElement(cx.elt('Mention', pos, pos + (token.to - token.from)));
      },
    },
  ],
};
