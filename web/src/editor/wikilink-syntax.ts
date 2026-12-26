/**
 * `[[Note]]`, `[[Note|alias]]`, `[[Note#Heading]]` and `![[embed]]` for the
 * editor's markdown parser: one leaf node each, `Wikilink` and `WikiEmbed`,
 * covering the whole construct including its brackets (and the `!`).
 *
 * `@lezer/markdown` reads `[[Note]]` as a shortcut-reference Link around
 * `[Note]`, and `![[a.png]]` as an Image reference. This extension runs before
 * Link and Image, so the whole construct is claimed at its first `[` / `!` and
 * nothing inside it is parsed again: no nested Link, Emphasis or URL.
 *
 * The grammar is not written here. `wikilinkRegExp()` (shared/ofm/wikilink.ts)
 * decides what is a wikilink, and the masking of inline code and the backslash
 * rule are the OFM scanner's (shared/ofm/scan.ts), so this parser and
 * `scanOfm` find the same ranges wherever the scanner's other inputs agree
 * with the Lezer tree. Where they cannot — the scanner is also told about raw
 * HTML and about `%%comments%%` / `$formulas$`, which an inline parser does not
 * know — that is a difference of context, not of grammar.
 */
import type { InlineContext, MarkdownConfig } from '@lezer/markdown';
import { maskText, type Range } from '@shared/ofm/scan';
import { wikilinkRegExp } from '@shared/ofm/wikilink';

const BACKTICK = 96;
const BACKSLASH = 92;

/** True for the ASCII punctuation a backslash escapes (CommonMark). */
const isEscapable = (code: number) => (code >= 33 && code <= 47) || (code >= 58 && code <= 64) || (code >= 91 && code <= 96) || (code >= 123 && code <= 126);

/**
 * Inline code spans of `text` starting in `[from, to)` (offsets relative to `from`), found the way
 * `@lezer/markdown`'s own InlineCode finds them: a run of N backticks opens a span that a later run of
 * exactly N backticks closes; a backslash escapes a backtick. `neverClosed` is shared across lines of the
 * same paragraph so unclosed runs of a given length never re-scan to the end of the paragraph.
 */
function codeSpans(text: string, from: number, to: number, neverClosed: Set<number>): Range[] {
  const spans: Range[] = [];
  for (let i = from; i < to; i++) {
    const code = text.charCodeAt(i);
    if (code === BACKSLASH && i + 1 < to && isEscapable(text.charCodeAt(i + 1))) {
      i++;
      continue;
    }
    if (code !== BACKTICK) continue;
    let start = i;
    while (start < text.length && text.charCodeAt(start) === BACKTICK) start++;
    const size = start - i;
    let close = -1;
    if (!neverClosed.has(size)) {
      for (let j = start, run = 0; j < text.length; j++) {
        if (text.charCodeAt(j) === BACKTICK) {
          run++;
          if (run === size && text.charCodeAt(j + 1) !== BACKTICK) {
            close = j + 1;
            break;
          }
        } else {
          run = 0;
        }
      }
    }
    if (close === -1) {
      neverClosed.add(size);
      i = start - 1;
    } else {
      spans.push([i - from, Math.min(close, to) - from]);
      i = close - 1;
    }
  }
  return spans;
}

/** The wikilink grammar as a sticky pattern: it is tried at one position, never searched for. */
const WIKILINK_AT = new RegExp(wikilinkRegExp().source, 'dy');

/** The start of an HTML tag, comment, declaration or processing instruction (what Lezer's HTMLTag parser opens on). */
const HTML_TAG_START = /<[A-Za-z\/!?]/;

interface LineInfo {
  start: number;
  end: number;
  /** The line as the paragraph has it. */
  text: string;
  /** The line with its inline code spans blanked out, or null when it holds no backtick. */
  masked: string | null;
}

/** The line last looked at, per paragraph: a hundred thousand `[` on one line must not re-read the line each time. */
const lastLine = new WeakMap<InlineContext, LineInfo>();

/** Backtick run lengths already known to have no closing run in this paragraph. */
const unclosedOf = new WeakMap<InlineContext, Set<number>>();

function unclosedRuns(cx: InlineContext): Set<number> {
  let set = unclosedOf.get(cx);
  if (!set) unclosedOf.set(cx, (set = new Set<number>()));
  return set;
}

function lineAt(cx: InlineContext, at: number): LineInfo {
  const cached = lastLine.get(cx);
  if (cached && at >= cached.start && at <= cached.end) return cached;
  const start = cx.text.lastIndexOf('\n', at - 1) + 1;
  const nl = cx.text.indexOf('\n', at);
  const end = nl === -1 ? cx.text.length : nl;
  const text = cx.text.slice(start, end);
  const info: LineInfo = {
    start,
    end,
    text,
    // A code span may run over a line break inside a paragraph, so spans are looked for from this line to the end of the
    // paragraph (as InlineCode does); only this line is masked.
    masked: text.includes('`') ? maskText(text, codeSpans(cx.text, start, end, unclosedRuns(cx))) : null,
  };
  lastLine.set(cx, info);
  return info;
}

/** The end (exclusive, document offset) of the wikilink or embed that starts at `pos`, or -1. */
function wikilinkEnd(cx: InlineContext, pos: number): number {
  const base = pos - cx.offset;
  const line = lineAt(cx, base);
  const source = line.masked ?? line.text;
  const at = base - line.start;
  WIKILINK_AT.lastIndex = at;
  const match = WIKILINK_AT.exec(source);
  if (!match) return -1;
  const [innerFrom, innerTo] = match.indices![2];
  const inner = source.slice(innerFrom, innerTo);
  const bar = inner.indexOf('|');
  const head = bar === -1 ? innerTo : innerFrom + bar;
  // Inline code is allowed in the alias, never in the path or fragment (scan.ts, findWikilinks).
  if (line.masked && source.slice(innerFrom, head) !== line.text.slice(innerFrom, head)) return -1;
  // Nor is raw HTML: `[[a <b> c]]` has an HTMLTag in its path, which reading mode keeps as HTML, so it is no link there.
  if (HTML_TAG_START.test(line.text.slice(innerFrom, head))) return -1;
  return pos + match[0].length;
}

export const FolioWikilink: MarkdownConfig = {
  defineNodes: [{ name: 'Wikilink' }, { name: 'WikiEmbed' }],
  parseInline: [
    {
      name: 'Wikilink',
      parse(cx, next, pos) {
        const embed = next === 33 /* '!' */;
        if (embed ? cx.char(pos + 1) !== 91 || cx.char(pos + 2) !== 91 : next !== 91 || cx.char(pos + 1) !== 91) return -1;
        const end = wikilinkEnd(cx, pos);
        if (end === -1) return -1;
        return cx.addElement(cx.elt(embed ? 'WikiEmbed' : 'Wikilink', pos, end));
      },
      // Before Link and Image, which would both claim the `[` (and the `!`).
      before: 'Link',
    },
  ],
};
