/**
 * The inline markup headings and llms.txt descriptions take off, found in time linear in the line. Each function does
 * exactly what the regular expression in its comment did (compared on millions of random lines). Those expressions read
 * to the end of the line from every `[` or `<`, so a long run of either held the event loop for seconds.
 */

/** `indexOf` for starting places that never go back: the string is read once however often it is asked. */
function seeker(s: string, find: (from: number) => number): (from: number) => number {
  let at = -2;
  return (from) => {
    if (at === -2 || (at !== -1 && at < from)) at = from < s.length ? find(from) : -1;
    return at;
  };
}

const charSeeker = (s: string, ch: string) => seeker(s, (from) => s.indexOf(ch, from));

/** Global replace: `match` says where a match that starts at `i` ends and what stands for it. */
function scan(s: string, match: (i: number) => { end: number; text: string } | null): string {
  let out = '';
  let copied = 0;
  for (let i = 0; i < s.length; i++) {
    const found = match(i);
    if (!found) continue;
    out += s.slice(copied, i) + found.text;
    copied = found.end;
    i = found.end - 1;
  }
  return out + s.slice(copied);
}

/** `/\[([^\]]*)\]\([^)]*\)/g` -> `$1`, with a leading `!` that is `optional`, `required`, or not looked at. */
export function unwrapLinks(s: string, bang: 'optional' | 'required' | 'none'): string {
  if (!s.includes('](')) return s;
  const bracket = charSeeker(s, ']');
  const paren = charSeeker(s, ')');
  return scan(s, (i) => {
    const hasBang = bang !== 'none' && s[i] === '!' && s[i + 1] === '[';
    if (bang === 'required' && !hasBang) return null;
    const open = hasBang ? i + 1 : i;
    if (s[open] !== '[') return null;
    const label = bracket(open + 1);
    if (label === -1 || s[label + 1] !== '(') return null;
    const end = paren(label + 2);
    return end === -1 ? null : { end: end + 1, text: s.slice(open + 1, label) };
  });
}

/** `/\[([^\]]+)\]\[[^\]]*\]/g` -> `$1` */
export function unwrapReferenceLinks(s: string): string {
  const bracket = charSeeker(s, ']');
  const second = charSeeker(s, ']');
  return scan(s, (i) => {
    if (s[i] !== '[') return null;
    const label = bracket(i + 1);
    if (label <= i + 1 || s[label + 1] !== '[') return null;
    const end = second(label + 2);
    return end === -1 ? null : { end: end + 1, text: s.slice(i + 1, label) };
  });
}

/** `/\[\^[^\]]+\]/g` -> nothing */
export function dropFootnoteReferences(s: string): string {
  const bracket = charSeeker(s, ']');
  return scan(s, (i) => {
    if (s[i] !== '[' || s[i + 1] !== '^') return null;
    const end = bracket(i + 2);
    return end <= i + 2 ? null : { end: end + 1, text: '' };
  });
}

/** `/<(https?:\/\/[^>\s]+)>/g` -> `$1` */
export function unwrapAutolinks(s: string): string {
  const stop = /[>\s]/g;
  const next = seeker(s, (from) => {
    stop.lastIndex = from;
    return stop.exec(s)?.index ?? -1;
  });
  return scan(s, (i) => {
    const scheme = s.startsWith('<http://', i) ? 8 : s.startsWith('<https://', i) ? 9 : 0;
    if (!scheme) return null;
    const end = next(i + scheme);
    return end <= i + scheme || s[end] !== '>' ? null : { end: end + 1, text: s.slice(i + 1, end) };
  });
}

/** `/<\/?[A-Za-z][^>]*>/g` -> nothing */
export function dropTags(s: string): string {
  const close = charSeeker(s, '>');
  return scan(s, (i) => {
    if (s[i] !== '<') return null;
    const name = s[i + 1] === '/' ? i + 2 : i + 1;
    if (!/[A-Za-z]/.test(s[name] ?? '')) return null;
    const end = close(name + 1);
    return end === -1 ? null : { end: end + 1, text: '' };
  });
}

/** `/<[^>]+>/g` -> nothing */
export function dropAngleBrackets(s: string): string {
  const close = charSeeker(s, '>');
  return scan(s, (i) => {
    if (s[i] !== '<') return null;
    const end = close(i + 1);
    return end <= i + 1 ? null : { end: end + 1, text: '' };
  });
}

/** `/\s+#+\s*$/` -> nothing: the closing hashes of an ATX heading. */
export function dropClosingHashes(s: string): string {
  let end = s.trimEnd().length;
  if (s[end - 1] !== '#') return s;
  while (s[end - 1] === '#') end--;
  const before = s.slice(0, end).trimEnd();
  return before.length === end ? s : before;
}

/** `/<\s*(names)\b[\s\S]*?<\s*\/\s*\1\s*>/gi` -> nothing, for `names` like `script|iframe`: a name not closed after one opening is not looked for again. */
export function stripPaired(s: string, names: string): string {
  const open = new RegExp(`<\\s*(${names})\\b`, 'gi');
  const unclosed = new Set<string>();
  let out = '';
  let copied = 0;
  for (let m = open.exec(s); m; m = open.exec(s)) {
    const name = m[1].toLowerCase();
    if (unclosed.has(name)) continue;
    const close = new RegExp(`<\\s*/\\s*${name}\\s*>`, 'gi');
    close.lastIndex = open.lastIndex;
    if (!close.test(s)) {
      unclosed.add(name);
      continue;
    }
    out += s.slice(copied, m.index);
    copied = open.lastIndex = close.lastIndex;
  }
  return out + s.slice(copied);
}
