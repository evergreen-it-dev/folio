/**
 * Finding a passage in a page's text for edit_page: exact occurrences, and, for the error when there is none, the one
 * place that differs only in ways a reader (or a model copying the text) does not see. A near miss is only ever shown,
 * never used as the place to edit.
 */

/**
 * Offsets of `needle` in `text`, at most `max`. Knuth-Morris-Pratt, so the time is linear whatever the two texts are:
 * `indexOf` takes seconds on a repetitive page with a long repetitive `needle`.
 */
export function occurrences(text: string, needle: string, { max, overlapping = false }: { max: number; overlapping?: boolean }): number[] {
  // fallback[i]: length of the longest proper prefix of needle[0..i] that is also its suffix.
  const fallback = new Int32Array(needle.length);
  for (let i = 1, k = 0; i < needle.length; i++) {
    while (k > 0 && needle.charCodeAt(i) !== needle.charCodeAt(k)) k = fallback[k - 1];
    if (needle.charCodeAt(i) === needle.charCodeAt(k)) k++;
    fallback[i] = k;
  }
  const found: number[] = [];
  for (let i = 0, k = 0; i < text.length && found.length < max; i++) {
    while (k > 0 && text.charCodeAt(i) !== needle.charCodeAt(k)) k = fallback[k - 1];
    if (text.charCodeAt(i) === needle.charCodeAt(k)) k++;
    if (k === needle.length) {
      found.push(i - needle.length + 1);
      k = overlapping ? fallback[k - 1] : 0;
    }
  }
  return found;
}

/** Longer pages get no near miss: folding takes about 50 ms per million characters. */
const FOLDED_TEXT_MAX = 2_000_000;

/** Putting a run of combining marks in canonical order takes the square of its length. Unicode's stream-safe text has at most 30. */
const LONG_MARK_RUN = /\p{M}{31}/u;

const FOLDED = new Map<string, string>([
  ...Array.from('‘’‚‛′‹›', (c) => [c, "'"] as const),
  ...Array.from('“”„‟″«»', (c) => [c, '"'] as const),
  ...Array.from('‐‑‒–—―−', (c) => [c, '-'] as const),
]);

/** Blanks; plain ASCII; anything else, with the ASCII character before it, which a combining mark may belong to. */
const TOKEN = /\s+|[!-~]+(?![^\s!-~])|[!-~]?[^\s!-~]+/g;

/** `text` with every run of blanks as one, plain quotes and dashes, and composed characters; `at[i]`: where character `i` comes from. */
async function folded(text: string, tick: () => Promise<void>): Promise<{ text: string; at: number[] }> {
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const at: number[] = [];
  const parts: string[] = [];
  let tokens = 0;
  for (const { 0: token, index } of text.matchAll(TOKEN)) {
    if (++tokens % 1_000 === 0) await tick();
    if (/^\s/.test(token)) {
      parts.push(token.includes('\n') ? '\n' : ' ');
      at.push(index);
    } else if (token.normalize('NFC') === token) {
      parts.push(token.replace(/[^!-~]/g, (c) => FOLDED.get(c) ?? c));
      for (let i = 0; i < token.length; i++) at.push(index + i);
    } else {
      for (const { segment, index: inToken } of graphemes.segment(token)) {
        const composed = segment.normalize('NFC');
        parts.push(FOLDED.get(composed) ?? composed);
        for (let i = 0; i < composed.length; i++) at.push(index + inToken);
      }
    }
  }
  at.push(text.length);
  return { text: parts.join(''), at };
}

/**
 * The one place in `text` that differs from `needle` only in blanks, blank lines, the kind of quotes and dashes, or in
 * how characters are composed (NFC, NFD); undefined when there is none, or more than one, or a text is not worth folding.
 */
export async function nearMiss(text: string, needle: string, tick: () => Promise<void>): Promise<{ start: number; end: number } | undefined> {
  if (text.length > FOLDED_TEXT_MAX || LONG_MARK_RUN.test(needle) || LONG_MARK_RUN.test(text)) return undefined;
  const wanted = (await folded(needle.trim(), tick)).text;
  if (wanted === '') return undefined;
  const page = await folded(text, tick);
  const found = occurrences(page.text, wanted, { max: 2, overlapping: true });
  if (found.length !== 1) return undefined;
  const { at } = page;
  const [first] = found;
  const next = first + wanted.length;
  // An end inside a composed character: that is another character, not the same one written differently.
  if (at[first] === at[first - 1] || at[next] === at[next - 1]) return undefined;

  // The blanks around the needle, as the page has them: the replacement was written with them.
  let start = at[first];
  let end = at[next];
  const blankAt = (i: number): boolean => i >= 0 && i < text.length && text[i] !== '\n' && /\s/.test(text[i]);
  const lead = /^\s*/.exec(needle)![0];
  const trail = needle.slice(needle.trimEnd().length);
  if (lead) while (blankAt(start - 1)) start--;
  if (trail) while (blankAt(end)) end++;
  if (lead.includes('\n') && text[start - 1] === '\n') start--;
  if (trail.includes('\n') && text[end] === '\n') end++;
  return { start, end };
}

/** `text` as a JSON string in which what looks like something else is escaped: blanks other than the space, and every character beyond ASCII when some are decomposed. */
export function visibleJson(text: string): string {
  const hidden = text.normalize('NFC') === text ? /[^\S ]/g : /[^ -~]/g;
  return JSON.stringify(text).replace(hidden, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
