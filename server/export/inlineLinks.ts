/**
 * Inline links and images of one markdown line, found in time linear in its length. A line can be a stored table cell
 * that a guest sent through a public form, and it is read again on the event loop by every Markdown export of the page,
 * share links and public sites included. The regular expression this replaces read to the end of the line from every
 * `[`, so a long run of brackets held the server for seconds.
 *
 * It finds exactly what this pattern found (inlineLinks.test.ts compares the two):
 *   /(!?)\[((?:[^\][\\]|\\.|\[[^\]]*\])*)\]\(\s*(<[^>]*>|[^()\s]*(?:\([^()]*\)[^()\s]*)*)((?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?)\s*\)/g
 */
export type InlineLinkReplacer = (whole: string, bang: string, text: string, href: string, title: string) => string;

const WHITESPACE = /\s/;
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

/** at[i] = the first position >= i holding `ch`, else -1. */
function nextOf(line: string, ch: string): Int32Array {
  const at = new Int32Array(line.length + 1).fill(-1);
  for (let i = line.length - 1; i >= 0; i--) at[i] = line[i] === ch ? i : at[i + 1];
  return at;
}

/** `line.replace(pattern, fn)` for the inline link pattern above. */
export function replaceInlineLinks(line: string, fn: InlineLinkReplacer): string {
  if (!line.includes('](')) return line;
  const n = line.length;
  const bracket = nextOf(line, ']');
  const angle = nextOf(line, '>');
  const paren = nextOf(line, ')');
  const double = nextOf(line, '"');
  const single = nextOf(line, "'");

  // All filled from the right, so that each is one pass however many places ask.
  const textEnd = new Int32Array(n + 2).fill(n); // where the link text that starts here stops
  const hrefEnd = new Int32Array(n + 1).fill(n); // where a bare address that starts here stops
  const solid = new Int32Array(n + 1).fill(n); // the first position >= i that is not whitespace
  let nextParen = -1; // the first `(` or `)` to the right of i
  for (let i = n - 1; i >= 0; i--) {
    const c = line[i];
    const space = WHITESPACE.test(c);
    solid[i] = space ? solid[i + 1] : i;
    if (c === ']') textEnd[i] = i;
    else if (c === '\\') textEnd[i] = i + 1 < n && !LINE_TERMINATOR.test(line[i + 1]) ? textEnd[i + 2] : i;
    else if (c === '[') textEnd[i] = bracket[i + 1] === -1 ? i : textEnd[bracket[i + 1] + 1];
    else textEnd[i] = textEnd[i + 1];
    if (c === '(') hrefEnd[i] = nextParen !== -1 && line[nextParen] === ')' ? hrefEnd[nextParen + 1] : i;
    else if (c === ')' || space) hrefEnd[i] = i;
    else hrefEnd[i] = hrefEnd[i + 1];
    if (c === '(' || c === ')') nextParen = i;
  }

  /** The optional title and the closing `)` after an address that ends at `from`. */
  const close = (from: number): { title: string; end: number } | null => {
    const at = solid[from];
    if (at > from) {
      const quote = line[at];
      const closing = quote === '"' ? double : quote === "'" ? single : quote === '(' ? paren : null;
      const last = closing ? closing[at + 1] : -1;
      if (last !== -1 && line[solid[last + 1]] === ')') return { title: line.slice(from, last + 1), end: solid[last + 1] + 1 };
    }
    return line[at] === ')' ? { title: '', end: at + 1 } : null;
  };

  const destination = (from: number): { href: string; title: string; end: number } | null => {
    const start = solid[from];
    if (line[start] === '<' && angle[start + 1] !== -1) {
      const tail = close(angle[start + 1] + 1);
      if (tail) return { href: line.slice(start, angle[start + 1] + 1), ...tail };
    }
    const tail = close(hrefEnd[start]);
    if (tail) return { href: line.slice(start, hrefEnd[start]), ...tail };
    // What is left of the pattern's backtracking: `( "title")` is an empty address followed by a title.
    const empty = start > from ? close(start - 1) : null;
    return empty ? { href: '', ...empty } : null;
  };

  // Many `[` can share one `](`: what follows it is read once.
  const seen = new Map<number, ReturnType<typeof destination>>();
  let out = '';
  let copied = 0;
  for (let i = 0; i < n; i++) {
    const bang = line[i] === '!' && line[i + 1] === '[' ? '!' : '';
    const open = i + bang.length;
    if (line[open] !== '[') continue;
    const end = textEnd[open + 1];
    if (line[end] !== ']' || line[end + 1] !== '(') continue;
    let found = seen.get(end);
    if (found === undefined) seen.set(end, (found = destination(end + 2)));
    if (!found) continue;
    out += line.slice(copied, i) + fn(line.slice(i, found.end), bang, line.slice(open + 1, end), found.href, found.title);
    copied = found.end;
    i = found.end - 1;
  }
  return out + line.slice(copied);
}
