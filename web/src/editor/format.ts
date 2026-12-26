/**
 * Inline formatting as pure text edits (round 21).
 *
 * Everything the floating toolbar and its hotkeys do is expressed here as a
 * small list of changes plus the selection they leave behind, so the exact same
 * logic drives the CodeMirror document and a table cell's `<textarea>` — and so
 * the whole toggle matrix can be checked without a browser.
 *
 * Marker choice is deliberate and constrained by two things: what GitHub and
 * GitLab render for a file that leaves this app, and what
 * `markdown/sanitizeSchema.ts` lets through in reading mode.
 *
 * - bold `**`, italic `*`, strike `~~`, code `` ` `` — plain GFM.
 * - underline `++text++` — markdown has no underline at all. It used to be the
 *   HTML pair `<ins>…</ins>`, and a tag pair knows nothing about the `**` pair
 *   around it: `<ins>**x</ins>**` (two pairs that cross) came out of the
 *   button whenever a selection started on a hidden `**`, and no renderer can
 *   show that (the owner, 08.10.2026: "HTML tags in markdown are evil").
 *   `++` is a delimiter pair like `~~`, which the parser nests and never
 *   crosses (shared/underline.ts and underline-syntax.ts). Pages written
 *   before keep their `<ins>`/`<u>` pairs: they are READ as underline runs
 *   (`FormatRun.legacy`) and replaced by `++` the moment the button touches
 *   them, never written.
 * - highlight `==text==`, with an optional colour `==text=={.green}` (the
 *   owner, 24.09.2026: "<mark> is html syntax, redo it as
 *   markdown-friendly" plus a colour choice). `==` is what Obsidian, Typora and
 *   markdown-friendly» plus a colour choice). `==` is what Obsidian, Typora and
 *   markdown-it write; `{.token}` is the markdown-it-attrs convention for a
 *   class. Neither is GFM, so GitHub shows them literally — the owner's call.
 *   Tokens are the shared palette (shared/palette.ts). The old
 *   `<mark>` keeps being read and toggled off, never written.
 *
 * Every edit here starts from the RUNS of a format on the line (`runsOf`):
 * where each marker pair opens and closes. That is what lets a partial
 * selection inside bold be un-bolded by splitting the run (`**a** b **c**`,
 * the owner, 24.09.2026: "I selected a piece of bold, cmd+b — it did not take
 * the bold off that part") instead of nesting another pair inside it.
 */
import { HIGHLIGHT_ATTR_RE } from '@shared/highlightAttr';
import { PALETTE_TOKENS, resolvePaletteToken, type PaletteSpelling } from '@shared/palette';
import { parseStatusAt, unescapeStatusLabel } from '@shared/status';
import { formatLinkTarget } from './paths';

export type InlineFormat = 'bold' | 'italic' | 'underline' | 'strike' | 'code' | 'highlight';

export interface InlineMarks {
  open: string;
  close: string;
}

export const INLINE_MARKS: Record<InlineFormat, InlineMarks> = {
  bold: { open: '**', close: '**' },
  italic: { open: '*', close: '*' },
  underline: { open: '++', close: '++' },
  strike: { open: '~~', close: '~~' },
  code: { open: '`', close: '`' },
  highlight: { open: '==', close: '==' },
};

export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

export interface FormatEdit {
  /** Ascending, non-overlapping — safe to hand straight to `view.dispatch`. */
  changes: TextChange[];
  /** Where the selection ends up, in coordinates *after* the changes. */
  selection: { from: number; to: number };
}

const NO_EDIT: FormatEdit = { changes: [], selection: { from: 0, to: 0 } };

/** Apply an edit to a plain string — how the cell textarea (and the tests) use it. */
export function applyFormatEdit(text: string, edit: FormatEdit): string {
  let out = text;
  for (let i = edit.changes.length - 1; i >= 0; i--) {
    const change = edit.changes[i];
    out = out.slice(0, change.from) + change.insert + out.slice(change.to);
  }
  return out;
}

/**
 * `*` is italic and `**` is bold, so a `*` seen next to another `*` belongs to
 * the bold marker and must not be peeled off as an italic one — `**word**`
 * asked for italics is `***word***`, not `*word*`.
 */
function doubled(open: string, before: string, after: string): boolean {
  return open.length === 1 && before === open + open && after === open + open;
}

/** Shrink a selection onto the non-blank text inside it (a blank one is returned as it is). */
export function trimRange(text: string, from: number, to: number): { from: number; to: number } {
  let start = from;
  let end = to;
  while (start < end && /\s/.test(text[start])) start++;
  while (end > start && /\s/.test(text[end - 1])) end--;
  return start < end ? { from: start, to: end } : { from, to };
}

/* ------------------------------------------------------------------ runs -- */

/** One marker pair of a format and the text between: `**text**`, `==text=={.green}`, `<mark>text</mark>`. */
export interface FormatRun {
  outerFrom: number;
  innerFrom: number;
  innerTo: number;
  outerTo: number;
  /** The exact opening/closing text, so a moved marker is written back verbatim. */
  open: string;
  close: string;
  /** Highlight only: the palette token the run carries, if any. */
  color?: PaletteSpelling;
  /** Underline only: written as `<ins>`/`<u>` rather than `++` (a page from before `++`). */
  legacy?: boolean;
}

export const HIGHLIGHT_COLORS = PALETTE_TOKENS;

/** `<ins>`/`<u>` for the legacy underline, `<mark>` for the legacy highlight. */
const HTML_TAGS: Partial<Record<InlineFormat, string[]>> = {
  underline: ['ins', 'u'],
  highlight: ['mark'],
};

interface Marker {
  from: number;
  to: number;
}

/** Every run of exactly `need` copies of `ch` (an escaped one, or part of a longer run, is not a marker). */
function markersIn(text: string, ch: string, need: number): Marker[] {
  const out: Marker[] = [];
  for (let i = 0; i < text.length; ) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] !== ch) {
      i++;
      continue;
    }
    let j = i;
    while (j < text.length && text[j] === ch) j++;
    if (j - i === need) out.push({ from: i, to: j });
    i = j;
  }
  return out;
}

/**
 * Marker runs of `format` in `text`, in document order. Symmetric markers
 * (`**`, `*`, `~~`, `==`) pair the way CommonMark reads them: an opener must
 * be followed by a non-space and a closer preceded by one, so `*word *` is
 * NOT a run (the parser shows it as literal stars — the owner, 13.10.2026,
 * "Goals Q4 2026": `*… we pick them *` stayed raw in Live and the I button
 * lit up, because the old pairing just took stars two by two). Those
 * leftovers are `brokenRunsOf`. Inline code has no such rule. A run of the
 * marker character of a different length (`***`) is not this format's marker
 * and is skipped, and so is an escaped one. A highlight closer may carry
 * `{.token}`. HTML pairs (`<ins>…</ins>`, `<mark>…</mark>`) pair by tag name.
 */
export function runsOf(text: string, format: InlineFormat): FormatRun[] {
  const runs: FormatRun[] = format === 'underline' ? plusRuns(text) : [];
  const { open } = INLINE_MARKS[format];
  if (format !== 'underline') {
    const markers = markersIn(text, open[0], open.length);
    // Inline code has no flanking rule (a code span may start or end with a
    // space); every other symmetric marker pairs the way CommonMark does.
    const flanking = format !== 'code';
    let opener: Marker | null = null;
    for (const marker of markers) {
      const canClose = !flanking || (marker.from > 0 && !/\s/.test(text[marker.from - 1]));
      const canOpen = !flanking || (marker.to < text.length && !/\s/.test(text[marker.to]));
      if (opener && canClose && marker.from > opener.to) {
        let to = marker.to;
        let color: PaletteSpelling | undefined;
        if (format === 'highlight') {
          const attr = HIGHLIGHT_ATTR_RE.exec(text.slice(marker.to));
          if (attr) {
            to = marker.to + attr[0].length;
            // `{.Green}` reads as green; the run keeps the lower-case spelling, so a recolour writes it that way.
            if (resolvePaletteToken(attr[1])) color = attr[1].toLowerCase() as PaletteSpelling;
          }
        }
        runs.push({
          outerFrom: opener.from,
          innerFrom: opener.to,
          innerTo: marker.from,
          outerTo: to,
          open: text.slice(opener.from, opener.to),
          close: text.slice(marker.from, to),
          color,
        });
        opener = null;
      } else if (canOpen) {
        // A newer opener replaces a pending one: in `*a *b*` the first star
        // stays literal and `*b*` is the emphasis, as CommonMark reads it.
        opener = marker;
      }
    }
  }
  const tags = HTML_TAGS[format];
  if (tags) {
    const re = new RegExp(`<(\\/?)(${tags.join('|')})\\s*>`, 'gi');
    const stack: { from: number; to: number; name: string }[] = [];
    // A tag inside inline code is code, not a marker (same length, so offsets agree).
    const scanned = format === 'underline' ? maskCode(text) : text;
    for (let m = re.exec(scanned); m; m = re.exec(scanned)) {
      const name = m[2].toLowerCase();
      if (!m[1]) {
        stack.push({ from: m.index, to: m.index + m[0].length, name });
        continue;
      }
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].name !== name) continue;
        const start = stack[k];
        stack.length = k;
        if (m.index > start.to) {
          runs.push({
            outerFrom: start.from,
            innerFrom: start.to,
            innerTo: m.index,
            outerTo: m.index + m[0].length,
            open: text.slice(start.from, start.to),
            close: m[0],
            ...(format === 'underline' ? { legacy: true } : {}),
          });
        }
        break;
      }
    }
  }
  return runs.sort((a, b) => a.outerFrom - b.outerFrom);
}

/**
 * Marker pairs that read like a run but are not one, because whitespace sits
 * just inside a marker: `*word *`, `* word*`, `** word **`. The parser shows
 * their markers as literal text, so they are never a run (and never an
 * "active" button); what the toolbar does with them is `repairRunEdit`.
 *
 * Only markers no real run uses are paired, two neighbours at a time, and
 * only when there is text between them on the same line. A list bullet (`* `
 * at the start of a line) is not a marker. Inline code has no flanking rule,
 * so it has no broken pairs.
 */
export function brokenRunsOf(text: string, format: InlineFormat): FormatRun[] {
  if (format === 'code') return [];
  const { open } = INLINE_MARKS[format];
  const used = new Set<number>();
  for (const run of runsOf(text, format)) {
    if (!run.legacy) used.add(run.outerFrom).add(run.innerTo);
  }
  const scan = format === 'underline' ? maskCode(text) : text;
  const loose = markersIn(scan, open[0], open.length).filter((marker) => {
    if (used.has(marker.from)) return false;
    if (open !== '*') return true;
    const lineStart = text.lastIndexOf('\n', marker.from - 1) + 1;
    const bullet = !/\S/.test(text.slice(lineStart, marker.from)) && /\s/.test(text[marker.to] ?? ' ');
    return !bullet;
  });
  const out: FormatRun[] = [];
  for (let k = 0; k + 1 < loose.length; ) {
    const a = loose[k];
    const b = loose[k + 1];
    const inner = text.slice(a.to, b.from);
    if (/\S/.test(inner) && !inner.includes('\n') && (/^\s/.test(inner) || /\s$/.test(inner))) {
      // A highlight closer carries its colour: `==word =={.green}`.
      const attr = format === 'highlight' ? HIGHLIGHT_ATTR_RE.exec(text.slice(b.to)) : null;
      const outerTo = b.to + (attr ? attr[0].length : 0);
      out.push({
        outerFrom: a.from,
        innerFrom: a.to,
        innerTo: b.from,
        outerTo,
        open: text.slice(a.from, a.to),
        close: text.slice(b.from, outerTo),
      });
      k += 2;
    } else k += 1;
  }
  return out;
}

/** The run whose text (markers included) holds `[from, to]`, if any. */
function runAround(runs: readonly FormatRun[], from: number, to: number): FormatRun | null {
  return runs.find((run) => run.outerFrom <= from && to <= run.outerTo) ?? null;
}

/**
 * Whether the selection (or caret) sits in this format — the pressed state
 * of a toolbar button. True inside a run, on its markers, or when the
 * selection is the run itself.
 */
export function formatActiveIn(text: string, from: number, to: number, format: InlineFormat): boolean {
  const start = Math.max(0, Math.min(from, text.length));
  const end = Math.max(start, Math.min(to, text.length));
  const sel = start === end ? { from: start, to: end } : trimRange(text, start, end);
  const runs = runsOf(text, format);
  if (runAround(runs, sel.from, sel.to) !== null) return true;
  // Underline can also be several runs side by side (`++a++ ++b++`), all of it selected.
  return format === 'underline' && sel.from < sel.to && underlineCovers(text, runs, sel.from, sel.to);
}

/**
 * The edit for a selection that is nothing but whitespace: none. A pair of
 * markers around blanks is not a format in any renderer, so every button
 * leaves such a selection alone (and keeps it selected).
 */
function blankSelection(text: string, from: number, to: number): FormatEdit | null {
  if (from >= to || /\S/.test(text.slice(from, to))) return null;
  return { changes: [], selection: { from, to } };
}

/**
 * Mend a broken pair (`brokenRunsOf`): the markers move to the first and last
 * non-blank character and the blanks they were hugging go outside, so
 * `*word *` becomes `*word* ` and `* word*` becomes ` *word*`. Pressing the
 * button on such text means "make this italic", and this is the one reading
 * of it that ends with the style actually showing; adding another pair around
 * the old stars (`**word* *`) would only bury the problem.
 */
function repairRunEdit(text: string, run: FormatRun, from: number, to: number): FormatEdit {
  const inner = text.slice(run.innerFrom, run.innerTo);
  const lead = /^\s*/.exec(inner)![0].length;
  const trail = /\s*$/.exec(inner)![0].length;
  const coreFrom = run.innerFrom + lead;
  const coreTo = run.innerTo - trail;
  const changes: TextChange[] = [];
  if (lead > 0) {
    changes.push({ from: run.outerFrom, to: run.innerFrom, insert: '' }, { from: coreFrom, to: coreFrom, insert: run.open });
  }
  if (trail > 0) {
    changes.push({ from: coreTo, to: coreTo, insert: run.close }, { from: run.innerTo, to: run.outerTo, insert: '' });
  }
  const a = Math.max(coreFrom, Math.min(from, coreTo));
  const b = Math.max(a, Math.min(to, coreTo));
  const start = mapPos(changes, a, 1);
  return { changes, selection: { from: start, to: a === b ? start : mapPos(changes, b, -1) } };
}

/** Back over whitespace from `pos`, no further than `floor`. */
function backOverSpace(text: string, pos: number, floor: number): number {
  while (pos > floor && /\s/.test(text[pos - 1])) pos--;
  return pos;
}

/** Forward over whitespace from `pos`, no further than `ceil`. */
function overSpace(text: string, pos: number, ceil: number): number {
  while (pos < ceil && /\s/.test(text[pos])) pos++;
  return pos;
}

/**
 * Take `[from, to]` out of `run` — the part becomes plain, what is left of the
 * run on either side keeps its markers, and whitespace at the cut moves
 * outside them (GFM does not read `**a **` as bold). A caret gets the pair
 * closed and reopened around it, so typing there is plain text.
 */
function splitRunEdit(text: string, run: FormatRun, from: number, to: number): FormatEdit {
  const { innerFrom, innerTo, open, close } = run;
  if (from === to) {
    if (from <= innerFrom) return { changes: [], selection: { from: run.outerFrom, to: run.outerFrom } };
    if (from >= innerTo) return { changes: [], selection: { from: run.outerTo, to: run.outerTo } };
    return {
      changes: [{ from, to: from, insert: close + open }],
      selection: { from: from + close.length, to: from + close.length },
    };
  }
  const closeAt = backOverSpace(text, from, innerFrom);
  const openAt = overSpace(text, to, innerTo);
  const keepHead = closeAt > innerFrom;
  const keepTail = openAt < innerTo;
  const changes: TextChange[] = [];
  let shift = 0;
  if (keepHead) {
    changes.push({ from: closeAt, to: closeAt, insert: close });
    shift += close.length;
  } else {
    changes.push({ from: run.outerFrom, to: innerFrom, insert: '' });
    shift -= open.length;
  }
  if (keepTail) changes.push({ from: openAt, to: openAt, insert: open });
  else changes.push({ from: innerTo, to: run.outerTo, insert: '' });
  return { changes, selection: { from: from + shift, to: to + shift } };
}

/**
 * Toggle one inline format over `[from, to)` of `text`.
 *
 * Off when the selection is a run (markers inside it) or a run's text
 * (markers just outside it) — both mean "turn this off"; off for the
 * selected PART of a run by splitting it (`splitRunEdit`); on otherwise.
 */
export function inlineFormatEdit(
  text: string,
  from: number,
  to: number,
  format: InlineFormat,
): FormatEdit {
  // A `:status[…]{…}` badge is one unit: a selection that touches it (or sits
  // inside its label) formats the whole badge, never a piece of the directive.
  const whole = expandOverStatus(text, Math.max(0, Math.min(from, text.length)), Math.max(0, Math.min(to, text.length)));
  return inlineFormatEditRaw(text, whole.from, whole.to, format);
}

/**
 * Inside backticks every marker is literal text (`` `==done==` `` shows its
 * `==` in Reading), so a mark button leaves the inside of an inline code span
 * alone: `'noop'` for a caret, and for a selection of (part of) its text the
 * span itself (backticks included), so the marks go around it — like the
 * underline already did, and like they do when the backticks are selected too.
 */
function codeSpanGuard(text: string, start: number, end: number): 'noop' | { from: number; to: number } | null {
  for (const span of inlineSpans(text)) {
    if (span.kind !== 'code') continue;
    const ticks = /^`+/.exec(text.slice(span.from, span.to))![0].length;
    const innerFrom = span.from + ticks;
    const innerTo = span.to - ticks;
    if (start < innerFrom || end > innerTo) continue;
    return start === end ? 'noop' : { from: span.from, to: span.to };
  }
  return null;
}

function inlineFormatEditRaw(
  text: string,
  from: number,
  to: number,
  format: InlineFormat,
): FormatEdit {
  let start = Math.max(0, Math.min(from, text.length));
  let end = Math.max(start, Math.min(to, text.length));
  if (format !== 'code') {
    const guard = codeSpanGuard(text, start, end);
    if (guard === 'noop') return { changes: [], selection: { from: start, to: end } };
    if (guard) ({ from: start, to: end } = guard);
  }
  if (format === 'underline') return underlineEdit(text, start, end);
  const { open, close } = INLINE_MARKS[format];

  const blank = blankSelection(text, start, end);
  if (blank) return blank;

  // Corrupted `****…****` runs around the selection: the button clears them
  // (the text ends up plain) instead of stacking another pair on top.
  if ((format === 'bold' || format === 'italic') && start < end) {
    const stray = strayMarkerChanges(text, start, end);
    if (stray.length > 0) {
      return {
        changes: stray,
        selection: { from: mapPos(stray, start, 1), to: mapPos(stray, end, -1) },
      };
    }
  }

  let inner = start === end ? { from: start, to: end } : trimRange(text, start, end);
  // A selection that crosses a run of ANOTHER format (`**==a b**c==`) would
  // interleave the markers, and Reading prints whichever pair it cannot
  // close: it takes that run whole instead.
  if (inner.from < inner.to) inner = widenOverCrossedRuns(text, inner, format);
  const run = runAround(runsOf(text, format), inner.from, inner.to);
  if (!run) {
    const broken = runAround(brokenRunsOf(text, format), inner.from, inner.to);
    if (broken) {
      // Bold only (italic keeps mending, see format-padding.test.ts). The whole of a broken pair selected (`**x **`, shown with its stars in
      // Live): the button reads it as "this is bold" and takes it off. Only a
      // part of it is mended, so the style shows once the markers hug the text.
      const body = text.slice(broken.innerFrom, broken.innerTo);
      const coreFrom = broken.innerFrom + /^\s*/.exec(body)![0].length;
      const coreTo = broken.innerTo - /\s*$/.exec(body)![0].length;
      if (format === 'bold' && inner.from < inner.to && inner.from <= coreFrom && inner.to >= coreTo) {
        const changes = [
          { from: broken.outerFrom, to: broken.innerFrom, insert: '' },
          { from: broken.innerTo, to: broken.outerTo, insert: '' },
        ];
        return { changes, selection: { from: broken.outerFrom, to: broken.innerTo - broken.open.length } };
      }
      return repairRunEdit(text, broken, inner.from, inner.to);
    }
  }
  if (run) {
    // The whole run, markers or not: off. Checked on the run rather than on
    // the plain marker strings so a `<mark>` run or a coloured `==…=={.x}` run
    // loses its whole closer, attribute included.
    const whole =
      (inner.from <= run.innerFrom && inner.to >= run.innerTo) ||
      (inner.from === run.outerFrom && inner.to === run.outerTo);
    if (whole && inner.from < inner.to) {
      return {
        changes: [
          { from: run.outerFrom, to: run.innerFrom, insert: '' },
          { from: run.innerTo, to: run.outerTo, insert: '' },
        ],
        selection: { from: run.outerFrom, to: run.innerTo - run.open.length },
      };
    }
    // On a marker (caret or selection touching it): treat as the visible edge.
    const s = Math.max(run.innerFrom, Math.min(inner.from, run.innerTo));
    const e = Math.max(run.innerFrom, Math.min(inner.to, run.innerTo));
    return splitRunEdit(text, run, s, e);
  }

  // No run of this format here (`***x***` is bold+italic, not a bold run):
  // the plain marker strings still decide the two exact-match cases.
  const selected = text.slice(start, end);
  if (
    selected.length >= open.length + close.length &&
    selected.startsWith(open) &&
    selected.endsWith(close) &&
    !doubled(open, selected.slice(0, 2), selected.slice(-2))
  ) {
    return {
      changes: [
        { from: start, to: start + open.length, insert: '' },
        { from: end - close.length, to: end, insert: '' },
      ],
      selection: { from: start, to: end - open.length - close.length },
    };
  }

  if (
    start >= open.length &&
    text.slice(start - open.length, start) === open &&
    text.slice(end, end + close.length) === close &&
    !doubled(open, text.slice(Math.max(0, start - 2), start), text.slice(end, end + 2))
  ) {
    return {
      changes: [
        { from: start - open.length, to: start, insert: '' },
        { from: end, to: end + close.length, insert: '' },
      ],
      selection: { from: start - open.length, to: end - open.length },
    };
  }

  // Wrapping a selection that carries its own padding would put the markers
  // around the spaces, which GFM then refuses to read as emphasis at all.
  // Runs of the same format inside lose their own markers: `==a ==b== c==`
  // does not nest — Reading closed the outer highlight at the inner opener and
  // printed the rest with its `==`.
  const nested = runsOf(text, format)
    .filter((r) => r.outerFrom >= inner.from && r.outerTo <= inner.to && (r.outerFrom > inner.from || r.outerTo < inner.to))
    .sort((a, b) => a.outerFrom - b.outerFrom);
  // A run of the same format that ends right where the selection starts (or
  // starts right where it ends) is extended, not butted against: `**a****b**`
  // would be written otherwise, and that pile of stars is what a second press
  // turned into `********`.
  const mergeable = format === 'bold' || format === 'italic' || format === 'strike';
  const same = mergeable && inner.from < inner.to ? runsOf(text, format) : [];
  const left = same.find((r) => r.outerTo === inner.from && r.open === open && r.close === close) ?? null;
  const right = same.find((r) => r.outerFrom === inner.to && r.open === open && r.close === close) ?? null;
  const changes: TextChange[] = left
    ? [{ from: left.innerTo, to: left.outerTo, insert: '' }]
    : [{ from: inner.from, to: inner.from, insert: open }];
  let removed = 0;
  let last = inner.from;
  for (const run of nested) {
    if (run.outerFrom < last) continue; // inside one already taken apart
    changes.push({ from: run.outerFrom, to: run.innerFrom, insert: '' }, { from: run.innerTo, to: run.outerTo, insert: '' });
    removed += run.innerFrom - run.outerFrom + (run.outerTo - run.innerTo);
    last = run.outerTo;
  }
  changes.push(right ? { from: right.outerFrom, to: right.innerFrom, insert: '' } : { from: inner.to, to: inner.to, insert: close });
  const lead = left ? -left.close.length : open.length;
  return {
    changes,
    selection: { from: inner.from + lead, to: inner.to + lead - removed },
  };
}

function widenOverCrossedRuns(text: string, range: { from: number; to: number }, format: InlineFormat): { from: number; to: number } {
  const others = (['bold', 'italic', 'strike', 'highlight', 'code', 'underline'] as const).filter((f) => f !== format).flatMap((f) => runsOf(text, f));
  const same = format === 'underline' ? [] : runsOf(text, format);
  let { from, to } = range;
  for (let changed = true; changed; ) {
    changed = false;
    // A run of the SAME format that the selection only partly covers: wrapping
    // would nest the pairs (`==Intro ==ma==rked==`, which Reading cannot close),
    // so the selection takes that run whole and the nested pair is dissolved.
    for (const run of same) {
      const overlaps = from < run.outerTo && to > run.outerFrom;
      const inside = from >= run.outerFrom && to <= run.outerTo;
      const covers = from <= run.outerFrom && to >= run.outerTo;
      if (!overlaps || inside || covers) continue;
      from = Math.min(from, run.outerFrom);
      to = Math.max(to, run.outerTo);
      changed = true;
    }
    for (const run of others) {
      // Holding (part of) one of its markers and not the other: the markers would interleave.
      const opener = from < run.innerFrom && to > run.outerFrom;
      const closer = from < run.outerTo && to > run.innerTo;
      if (opener === closer) continue;
      from = Math.min(from, run.outerFrom);
      to = Math.max(to, run.outerTo);
      changed = true;
    }
  }
  return { from, to };
}

/* ------------------------------------------------------------- underline -- */

const FLANK_PUNCTUATION = /[!-/:-@[-`{-~¡§«¶·»¿‐-‧‰-⁞⸀-⹿]/;

/** `text` with the inside of inline code spans blanked (same length), so a `++` in code is not a marker. */
function maskCode(text: string): string {
  let out = text;
  for (const span of inlineSpans(text)) {
    if (span.kind !== 'code') continue;
    out =
      out.slice(0, span.from) +
      out.slice(span.from, span.to).replace(/[^`]/g, 'x') +
      out.slice(span.to);
  }
  return out;
}

/**
 * The `++text++` runs of `text`, found with the same flanking rules as the
 * parser (underline-syntax.ts): a pair opens only before a non-space, closes
 * only after a non-space, exactly two plus signs, so `C++ and C++`, `a + b`
 * and `++ x ++` are not runs.
 */
function plusRuns(text: string): FormatRun[] {
  const scan = maskCode(text);
  const runs: FormatRun[] = [];
  const openers: { from: number; to: number }[] = [];
  for (let i = 0; i < scan.length; ) {
    if (scan[i] === '\\') {
      i += 2;
      continue;
    }
    if (scan[i] !== '+') {
      i++;
      continue;
    }
    let j = i;
    while (j < scan.length && scan[j] === '+') j++;
    if (j - i !== 2) {
      i = j;
      continue;
    }
    const before = i > 0 ? scan[i - 1] : '';
    const after = j < scan.length ? scan[j] : '';
    const sBefore = before === '' || /\s/.test(before);
    const sAfter = after === '' || /\s/.test(after);
    const pBefore = FLANK_PUNCTUATION.test(before);
    const pAfter = FLANK_PUNCTUATION.test(after);
    const canOpen = !sAfter && (!pAfter || sBefore || pBefore);
    const canClose = !sBefore && (!pBefore || sAfter || pAfter);
    const opener = canClose ? openers.pop() : undefined;
    if (opener) {
      if (i > opener.to) {
        runs.push({
          outerFrom: opener.from,
          innerFrom: opener.to,
          innerTo: i,
          outerTo: j,
          open: '++',
          close: '++',
        });
      }
    } else if (canOpen) {
      openers.push({ from: i, to: j });
    }
    i = j;
  }
  return runs;
}

/** `***x***` — bold and italic in one, which neither `**` nor `*` pairing reports. */
function tripleRuns(text: string): FormatRun[] {
  const runs: FormatRun[] = [];
  let opener: { from: number; to: number } | null = null;
  for (let i = 0; i < text.length; ) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] !== '*') {
      i++;
      continue;
    }
    let j = i;
    while (j < text.length && text[j] === '*') j++;
    if (j - i === 3) {
      if (!opener) opener = { from: i, to: j };
      else {
        if (i > opener.to) {
          runs.push({ outerFrom: opener.from, innerFrom: opener.to, innerTo: i, outerTo: j, open: '***', close: '***' });
        }
        opener = null;
      }
    }
    i = j;
  }
  return runs;
}

/** Formats an underline may sit inside or around, but never cross. */
export function containerRuns(text: string): FormatRun[] {
  return [
    ...runsOf(text, 'bold'),
    ...runsOf(text, 'italic'),
    ...runsOf(text, 'strike'),
    ...runsOf(text, 'highlight'),
    ...tripleRuns(text),
  ];
}

/** Two runs that overlap without one holding the other: the shape `<ins>**x</ins>**` has. */
function crosses(a: FormatRun, b: FormatRun): boolean {
  return (
    (a.outerFrom < b.outerFrom && b.outerFrom < a.outerTo && a.outerTo < b.outerTo) ||
    (b.outerFrom < a.outerFrom && a.outerFrom < b.outerTo && b.outerTo < a.outerTo)
  );
}

/**
 * Whether every visible character of `[from, to)` is underlined: each one is
 * whitespace, part of an underline marker, or inside some run's text. The
 * button then takes the underline off; anything else puts it on.
 */
function underlineCovers(text: string, runs: readonly FormatRun[], from: number, to: number): boolean {
  // Markers of other formats (`**` hidden in live mode) are not visible text either.
  const others = containerRuns(text);
  let any = false;
  for (let i = from; i < to; i++) {
    if (/\s/.test(text[i])) continue;
    if (runs.some((run) => run.innerFrom <= i && i < run.innerTo)) {
      any = true;
      continue;
    }
    if (runs.some((run) => run.outerFrom <= i && i < run.outerTo)) continue; // a marker
    if (others.some((run) => i < run.innerFrom && i >= run.outerFrom || i >= run.innerTo && i < run.outerTo)) continue;
    return false;
  }
  return any;
}

/** Position `pos` after `changes` (ascending, non-overlapping) have been applied; `assoc` > 0 lands after text inserted exactly there. */
function mapPos(changes: readonly TextChange[], pos: number, assoc: 1 | -1): number {
  let delta = 0;
  for (const change of changes) {
    if (change.from > pos) break;
    const grow = change.insert.length - (change.to - change.from);
    if (change.to <= pos) {
      // A pure insert exactly at `pos` is before it only when asked to be.
      if (change.from === change.to && change.from === pos && assoc < 0) break;
      delta += grow;
      continue;
    }
    // `pos` is inside a replaced range: it collapses onto the start of what replaced it.
    return change.from + delta + (assoc > 0 ? change.insert.length : 0);
  }
  return pos + delta;
}

/** Sort, and fuse changes that touch (an insert at the edge of a deleted marker becomes one replacement). */
export function tidyChanges(changes: TextChange[]): TextChange[] {
  const sorted = [...changes].sort((a, b) => a.from - b.from || a.to - b.to);
  const out: TextChange[] = [];
  for (const change of sorted) {
    const last = out[out.length - 1];
    if (last && change.from <= last.to) {
      out[out.length - 1] = {
        from: last.from,
        to: Math.max(last.to, change.to),
        insert: last.insert + change.insert,
      };
    } else out.push({ ...change });
  }
  return out;
}

/**
 * Pieces of `[from, to)` an underline may wrap without crossing another
 * format: a run the range holds whole, or that holds the range, is fine;
 * one it only partly overlaps cuts the range at the run's markers, so
 * `**a b** c` with `b c` selected becomes `**a ++b++** ++c++`.
 */
function underlineSegments(from: number, to: number, containers: readonly FormatRun[]): [number, number][] {
  for (const run of containers) {
    if (!(run.outerFrom < to && from < run.outerTo)) continue;
    const holdsAll = from <= run.outerFrom && run.outerTo <= to;
    const insideText = run.innerFrom <= from && to <= run.innerTo;
    if (holdsAll || insideText) continue;
    const pieces: [number, number][] = [
      [from, Math.min(to, run.outerFrom)],
      [Math.max(from, run.innerFrom), Math.min(to, run.innerTo)],
      [Math.max(from, run.outerTo), to],
    ];
    return pieces.flatMap(([a, b]) => (a < b ? underlineSegments(a, b, containers) : []));
  }
  return [[from, to]];
}

/**
 * The pieces `++` pairs go around to underline `[from, to)`: widened over any
 * inline code span or link the range touches (those are wrapped whole, never
 * cut), then cut at the markers of every other format that is only partly
 * inside it, and trimmed so padding stays outside the marks.
 */
export function underlineWrapSegments(
  text: string,
  from: number,
  to: number,
  containers: readonly FormatRun[] = containerRuns(text),
): { from: number; to: number }[] {
  let a = from;
  let b = to;
  const opaque = inlineSpans(text);
  for (let moved = true; moved; ) {
    moved = false;
    for (const span of opaque) {
      if (!(span.from < b && a < span.to)) continue;
      if (a > span.from || b < span.to) {
        a = Math.min(a, span.from);
        b = Math.max(b, span.to);
        moved = true;
      }
    }
  }
  return underlineSegments(a, b, containers)
    .map(([x, y]) => trimRange(text, x, y))
    .filter((seg) => seg.from < seg.to);
}

/**
 * Toggle underline over `[from, to)`.
 *
 * Off when everything selected is already underlined (a part of a run is cut
 * out of it, a whole run loses its markers — `<ins>` tags of a page from
 * before `++` included); on otherwise, merging any underline the selection
 * touches into one. Never crosses another format: see `underlineSegments`,
 * and a selection that starts on a hidden `**` (what dragging over bold in
 * live mode gives) still produces `**++text++**`. Inline code and links are
 * wrapped whole, never cut.
 */
function underlineEdit(text: string, from: number, to: number): FormatEdit {
  const start = Math.max(0, Math.min(from, text.length));
  const end = Math.max(start, Math.min(to, text.length));
  const blank = blankSelection(text, start, end);
  if (blank) return blank;
  const sel = start === end ? { from: start, to: end } : trimRange(text, start, end);
  const runs = runsOf(text, 'underline');
  const containers = containerRuns(text);

  if (!runAround(runs, sel.from, sel.to)) {
    const broken = runAround(brokenRunsOf(text, 'underline'), sel.from, sel.to);
    if (broken) return repairRunEdit(text, broken, sel.from, sel.to);
  }

  if (sel.from === sel.to) {
    const run = runAround(runs, sel.from, sel.to);
    if (run) {
      if (run.legacy && containers.some((other) => crosses(run, other))) {
        const changes = tidyChanges([
          { from: run.outerFrom, to: run.innerFrom, insert: '' },
          { from: run.innerTo, to: run.outerTo, insert: '' },
        ]);
        const at = mapPos(changes, sel.from, 1);
        return { changes, selection: { from: at, to: at } };
      }
      const s = Math.max(run.innerFrom, Math.min(sel.from, run.innerTo));
      return splitRunEdit(text, plusRun(run), s, s);
    }
    return {
      changes: [
        { from: sel.from, to: sel.from, insert: '++' },
        { from: sel.from, to: sel.from, insert: '++' },
      ],
      selection: { from: sel.from + 2, to: sel.from + 2 },
    };
  }

  const touching = runs.filter((run) => run.outerFrom < sel.to && sel.from < run.outerTo);

  if (touching.length > 0 && underlineCovers(text, runs, sel.from, sel.to)) {
    const changes: TextChange[] = [];
    for (const run of touching) {
      const s = Math.max(run.innerFrom, sel.from);
      const e = Math.min(run.innerTo, sel.to);
      const whole = s <= run.innerFrom && e >= run.innerTo;
      // A crossed legacy pair cannot be rewritten as `++` around the rest
      // without crossing again, so it goes whole.
      const crossed = run.legacy === true && containers.some((other) => crosses(run, other));
      if (whole || crossed) {
        changes.push({ from: run.outerFrom, to: run.innerFrom, insert: '' }, { from: run.innerTo, to: run.outerTo, insert: '' });
      } else {
        changes.push(...legacySplit(text, run, s, e));
      }
    }
    const tidy = tidyChanges(changes);
    return { changes: tidy, selection: { from: mapPos(tidy, sel.from, 1), to: mapPos(tidy, sel.to, -1) } };
  }

  // On. Widen over the underline runs the selection touches (their markers
  // are dropped, the whole is wrapped once) and over any code span or link it
  // touches (wrapped whole, never cut).
  let a = sel.from;
  let b = sel.to;
  const drop: TextChange[] = [];
  for (const run of touching) {
    a = Math.min(a, run.outerFrom);
    b = Math.max(b, run.outerTo);
    drop.push({ from: run.outerFrom, to: run.innerFrom, insert: '' }, { from: run.innerTo, to: run.outerTo, insert: '' });
  }
  const segments = underlineWrapSegments(text, a, b, containers);
  if (segments.length === 0) return { changes: [], selection: { from: sel.from, to: sel.to } };

  const changes = [...drop];
  for (const seg of segments) {
    changes.push({ from: seg.from, to: seg.from, insert: '++' }, { from: seg.to, to: seg.to, insert: '++' });
  }
  const tidy = tidyChanges(changes);
  return {
    changes: tidy,
    // Just inside the first opening and the last closing `++` (the pair may
    // have been fused with a dropped one, so count from the outside).
    selection: {
      from: mapPos(tidy, segments[0].from, -1) + 2,
      to: mapPos(tidy, segments[segments.length - 1].to, 1) - 2,
    },
  };
}

/** `splitRunEdit` for an underline run; a legacy run's own tags that stay are rewritten as `++` too. */
function legacySplit(text: string, run: FormatRun, from: number, to: number): TextChange[] {
  const edit = splitRunEdit(text, plusRun(run), from, to);
  if (!run.legacy) return edit.changes;
  const changes = [...edit.changes];
  for (const [a, b] of [
    [run.outerFrom, run.innerFrom],
    [run.innerTo, run.outerTo],
  ]) {
    if (!changes.some((change) => change.from === a && change.to === b)) changes.push({ from: a, to: b, insert: '++' });
  }
  return changes;
}

/**
 * The run as `splitRunEdit` should re-emit it: a legacy `<ins>` run that
 * crosses nothing keeps its leftovers as `++`; the markers of a `++` run stay.
 */
function plusRun(run: FormatRun): FormatRun {
  return run.legacy ? { ...run, open: '++', close: '++', legacy: false } : run;
}

/* ---------------------------------------------------------- clear formatting -- */

const CLEARABLE: readonly InlineFormat[] = [
  "highlight",
  "underline",
  "strike",
  "bold",
  "italic",
  "code",
];

const INLINE_LINK = /(!?)\[((?:\\.|[^\]\\\n])*)\]\((?:<(?:\\[^\n]|[^<>\n\\])*>|(?:\\[^\s]|[^()\s\\]|\([^()\n]*\))*)(?:[ \t]+"[^"\n]*")?\)/g;

/** Inline links `[label](target "title")` (not images, not inside code spans): the whole link and its label. */
function linkRuns(text: string): { from: number; to: number; labelFrom: number; labelTo: number }[] {
  const runs: { from: number; to: number; labelFrom: number; labelTo: number }[] = [];
  const masked = text.replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
  INLINE_LINK.lastIndex = 0;
  for (let m = INLINE_LINK.exec(masked); m; m = INLINE_LINK.exec(masked)) {
    if (m[1]) continue;
    runs.push({ from: m.index, to: m.index + m[0].length, labelFrom: m.index + 1, labelTo: m.index + 1 + m[2].length });
  }
  return runs;
}

/** The word (letters, digits, `_`) the caret touches, or the caret itself when there is none. */
function wordAround(text: string, pos: number): { from: number; to: number } {
  const isWord = (ch: string | undefined) =>
    ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);
  let from = pos;
  let to = pos;
  while (from > 0 && isWord(text[from - 1])) from--;
  while (to < text.length && isWord(text[to])) to++;
  return { from, to };
}

/**
 * Runs of four or more `*` / `_` are never emphasis (`****`, `**********text**********`
 * as a pasted chat reply once wrote them): the parser shows every star. This
 * finds the ones inside `[from, to]` or hugging its edges and returns the
 * changes that delete them, so Clear formatting and the bold/italic buttons can
 * repair such a line. A line that is nothing but one run (a rule) is left alone,
 * and so is code.
 */
export function strayMarkerChanges(text: string, from: number, to: number): TextChange[] {
  const scan = maskCode(text);
  const out: TextChange[] = [];
  const re = /\*{4,}|_{4,}/g;
  for (let m = re.exec(scan); m; m = re.exec(scan)) {
    const a = m.index;
    const b = a + m[0].length;
    if (a > 0 && text[a - 1] === '\\') continue;
    if (b < from || a > to) continue;
    const lineFrom = text.lastIndexOf('\n', a - 1) + 1;
    const nl = text.indexOf('\n', b);
    const lineTo = nl < 0 ? text.length : nl;
    if (!/\S/.test(text.slice(lineFrom, a) + text.slice(b, lineTo))) continue;
    out.push({ from: a, to: b, insert: '' });
  }
  return out;
}

/**
 * Take every inline format (bold, italic, underline, strike, code, highlight
 * in any colour) off `[from, to)`. Each overlapping run is cut with the same
 * logic as the toggle buttons (`inlineFormatEdit`), so a selection covering
 * part of a bold run unbolds only that part and the rest keeps its markers.
 * Links, status tags, mentions and everything else are plain text to this and
 * stay. A caret acts on the word it touches; with no word, nothing happens.
 */
export function clearFormatEdit(
  text: string,
  from: number,
  to: number,
): FormatEdit {
  let start = Math.max(0, Math.min(from, text.length));
  let end = Math.max(start, Math.min(to, text.length));
  if (start === end) ({ from: start, to: end } = wordAround(text, start));
  if (start === end) return { changes: [], selection: { from, to } };

  let current = text;
  let sel = { from: start, to: end };
  const stray = strayMarkerChanges(text, start, end);
  if (stray.length > 0) {
    current = applyFormatEdit(text, { changes: stray, selection: sel });
    sel = { from: mapPos(stray, sel.from, 1), to: mapPos(stray, sel.to, -1) };
  }
  // Each step runs on the running string; the result is handed back as one replacement.
  // Taking a format out can leave its neighbours touching (`**==*x*==**` → `***x***`): go again until stable.
  for (let pass = 0, before = ""; pass < 4 && before !== current; pass++) {
    before = current;
    for (const kind of ["triple", ...CLEARABLE] as const) {
      for (let guard = 0; guard < 200; guard++) {
        const runs =
          kind === "triple" ? tripleRuns(current) : runsOf(current, kind);
        const run = runs.find(
          (r) => sel.from < r.innerTo && sel.to > r.innerFrom,
        );
        if (!run) break;
        const a = Math.max(sel.from, run.innerFrom);
        const b = Math.min(sel.to, run.innerTo);
        let edit: FormatEdit;
        if (kind === "triple") {
          // `***x***` is bold and italic in one run that neither toggle sees.
          edit =
            a <= run.innerFrom && b >= run.innerTo
              ? {
                  changes: [
                    { from: run.outerFrom, to: run.innerFrom, insert: "" },
                    { from: run.innerTo, to: run.outerTo, insert: "" },
                  ],
                  selection: {
                    from: run.outerFrom,
                    to: run.innerTo - run.open.length,
                  },
                }
              : splitRunEdit(current, run, a, b);
        } else {
          edit = inlineFormatEdit(current, a, b, kind);
        }
        if (edit.changes.length === 0) break;
        current = applyFormatEdit(current, edit);
        sel = {
          from: mapPos(edit.changes, sel.from, 1),
          to: mapPos(edit.changes, sel.to, -1),
        };
      }
    }
  }
  // Links are formatting too: `[label](url)` touching the selection goes back to its label.
  for (let guard = 0; guard < 200; guard++) {
    const link = linkRuns(current).find((r) => sel.from < r.to && sel.to > r.from);
    if (!link) break;
    const changes = [
      { from: link.from, to: link.labelFrom, insert: "" },
      { from: link.labelTo, to: link.to, insert: "" },
    ];
    current = applyFormatEdit(current, { changes, selection: sel });
    sel = {
      from: mapPos(changes, sel.from, 1),
      to: mapPos(changes, sel.to, -1),
    };
  }
  if (current === text)
    return { changes: [], selection: { from: start, to: end } };
  // One replacement from the first to the last differing character.
  let head = 0;
  while (
    head < text.length &&
    head < current.length &&
    text[head] === current[head]
  )
    head++;
  let tail = 0;
  while (
    tail < text.length - head &&
    tail < current.length - head &&
    text[text.length - 1 - tail] === current[current.length - 1 - tail]
  )
    tail++;
  return {
    changes: [
      {
        from: head,
        to: text.length - tail,
        insert: current.slice(head, current.length - tail),
      },
    ],
    selection: { from: Math.max(0, sel.from), to: Math.max(sel.from, sel.to) },
  };
}

/* ------------------------------------------------------ an empty marker pair -- */

/** A pair of markers a caret edit wrote with nothing between them (`****`), and where. */
export interface EmptyPair {
  from: number;
  to: number;
  open: string;
  close: string;
}

const PAIR_OPEN = new Set(Object.values(INLINE_MARKS).map((marks) => marks.open));
const PAIR_CLOSE = /^(?:\*\*|\*|\+\+|~~|`|==(?:\{\.[a-z]+\})?)$/;

/**
 * The empty pair a caret edit just wrote, if that is what it was: `open` and
 * `close` inserted at one spot (as one piece or two), caret between them.
 * `offset` shifts the positions (a slice of a larger document).
 */
export function emptyPairOf(edit: FormatEdit, offset: number): EmptyPair | null {
  const at = edit.changes[0]?.from;
  if (edit.changes.length < 1 || edit.changes.length > 2 || edit.changes.some((c) => c.from !== at || c.to !== at)) return null;
  if (edit.selection.from !== edit.selection.to) return null;
  const all = edit.changes.map((c) => c.insert).join('');
  const open = edit.changes.length === 2 ? edit.changes[0].insert : all.slice(0, edit.selection.from - at);
  const close = all.slice(open.length);
  if (edit.selection.from !== at + open.length) return null;
  if (!PAIR_OPEN.has(open) || !PAIR_CLOSE.test(close) || close.slice(0, 2) !== open.slice(0, 2)) return null;
  return { from: at + offset, to: at + offset + all.length, open, close };
}

/**
 * What a caret edit does to the empty pair already pending around the caret
 * (`prev`, in the coordinates of `text`, the text the edit applies to), as the
 * pair — now possibly several formats deep (`***`…`***`, `**~~`…`~~**`) —
 * that is empty after it. A second button inside `**|**` nests its markers
 * in the middle; the same button again takes its own markers out; anything
 * else ends the tracking (`null`). Without a pending pair, a plain
 * `emptyPairOf`.
 */
export function nextEmptyPair(prev: EmptyPair | null, edit: FormatEdit, text: string): EmptyPair | null {
  if (!prev || !pairIsEmpty(text, prev)) return emptyPairOf(edit, 0);
  const middle = prev.from + prev.open.length;
  if (edit.changes.length > 0 && edit.changes.every((c) => c.insert === '')) {
    // Taking markers out: only inside the pair, and what is left stays a pair.
    if (edit.changes.some((c) => c.from < prev.from || c.to > prev.to)) return null;
    const keep = (side: string, base: number) =>
      [...side].filter((_ch, i) => !edit.changes.some((c) => base + i >= c.from && base + i < c.to)).join('');
    const open = keep(prev.open, prev.from);
    const close = keep(prev.close, prev.to - prev.close.length);
    return open === '' && close === '' ? null : { from: prev.from, to: prev.from + open.length + close.length, open, close };
  }
  const next = emptyPairOf(edit, 0);
  if (!next || next.from !== middle) return null;
  const size = next.to - next.from;
  return { from: prev.from, to: prev.to + size, open: prev.open + next.open, close: next.close + prev.close };
}

/** Whether `pair` is still in `text`, with nothing between its markers. */
export function pairIsEmpty(text: string, pair: EmptyPair): boolean {
  return (
    pair.to - pair.from === pair.open.length + pair.close.length &&
    text.slice(pair.from, pair.from + pair.open.length) === pair.open &&
    text.slice(pair.to - pair.close.length, pair.to) === pair.close
  );
}

/* ------------------------------------------------------------- highlight -- */

/** `==` plus the colour attribute a token needs; yellow is the default and is written plain. */
export function highlightMarks(color: PaletteSpelling | null): InlineMarks {
  return { open: '==', close: color && color !== 'yellow' ? `=={.${color}}` : '==' };
}

/** The colour of the highlight run the selection sits in: a token, `null` for the default, `undefined` when not highlighted. */
export function highlightColorAt(text: string, from: number, to: number): PaletteSpelling | null | undefined {
  const start = Math.max(0, Math.min(from, text.length));
  const end = Math.max(start, Math.min(to, text.length));
  const sel = start === end ? { from: start, to: end } : trimRange(text, start, end);
  const run = runAround(runsOf(text, 'highlight'), sel.from, sel.to);
  if (!run) return undefined;
  return run.color ?? null;
}

/**
 * Paint `[from, to)` with a highlight colour (`null` = the default yellow).
 * Inside an existing run the run is rewritten: the selected part gets the
 * colour, what is left on either side keeps the run's own — so a word in the
 * middle of a green sentence can go red. Legacy `<mark>` runs come out as
 * `==…==` too. Outside any run it wraps like `inlineFormatEdit` would.
 */
export function highlightColorEdit(text: string, from: number, to: number, color: PaletteSpelling | null): FormatEdit {
  const marks = highlightMarks(color);
  let start = Math.max(0, Math.min(from, text.length));
  let end = Math.max(start, Math.min(to, text.length));
  const blank = blankSelection(text, start, end);
  if (blank) return blank;
  // Inside backticks the markers would be literal text: see `codeSpanGuard`.
  const guard = codeSpanGuard(text, start, end);
  if (guard === 'noop') return { changes: [], selection: { from: start, to: end } };
  if (guard) ({ from: start, to: end } = guard);
  let sel = start === end ? { from: start, to: end } : trimRange(text, start, end);
  // Like every format: a badge is taken whole, a crossed run of another format too.
  if (sel.from < sel.to) sel = widenOverCrossedRuns(text, expandOverStatus(text, sel.from, sel.to), 'highlight');
  const run = runAround(runsOf(text, 'highlight'), sel.from, sel.to);
  if (!run) {
    // Highlights inside lose their markers instead of nesting (`==a ==b== c==`).
    const nested = runsOf(text, 'highlight')
      .filter((r) => r.outerFrom >= sel.from && r.outerTo <= sel.to)
      .sort((a, b) => a.outerFrom - b.outerFrom);
    const changes: TextChange[] = [{ from: sel.from, to: sel.from, insert: marks.open }];
    let removed = 0;
    let last = sel.from;
    for (const r of nested) {
      if (r.outerFrom < last) continue;
      changes.push({ from: r.outerFrom, to: r.innerFrom, insert: '' }, { from: r.innerTo, to: r.outerTo, insert: '' });
      removed += r.innerFrom - r.outerFrom + (r.outerTo - r.innerTo);
      last = r.outerTo;
    }
    changes.push({ from: sel.to, to: sel.to, insert: marks.close });
    return {
      changes,
      selection: { from: sel.from + marks.open.length, to: sel.to + marks.open.length - removed },
    };
  }
  const own = highlightMarks(run.color ?? null);
  const s = Math.max(run.innerFrom, Math.min(sel.from, run.innerTo));
  const e = Math.max(run.innerFrom, Math.min(sel.to, run.innerTo));
  // A caret or a selection covering the run: recolour the whole run.
  const whole = s === e || (s <= run.innerFrom && e >= run.innerTo);
  const midFrom = whole ? run.innerFrom : s;
  const midTo = whole ? run.innerTo : e;
  const head = text.slice(run.innerFrom, midFrom).trimEnd();
  const gapBefore = text.slice(run.innerFrom + head.length, midFrom);
  const mid = text.slice(midFrom, midTo);
  const tail = text.slice(midTo, run.innerTo).trimStart();
  const gapAfter = text.slice(midTo, run.innerTo - tail.length);
  const before = head ? `${own.open}${head}${own.close}${gapBefore}` : gapBefore;
  const after = tail ? `${gapAfter}${own.open}${tail}${own.close}` : gapAfter;
  const insert = `${before}${marks.open}${mid}${marks.close}${after}`;
  const midAt = run.outerFrom + before.length + marks.open.length;
  return {
    changes: [{ from: run.outerFrom, to: run.outerTo, insert }],
    selection: whole && s === e
      ? { from: midAt + (s - run.innerFrom), to: midAt + (s - run.innerFrom) }
      : { from: midAt, to: midAt + mid.length },
  };
}

/* ------------------------------------------------------------------ link -- */

/**
 * The words a link is written with when the author has not supplied them yet.
 * Plain latin markup placeholders, like the `![${alt}](${path.png})` entry in
 * block-commands.ts — they are never read as prose, only ever typed over.
 */
export const LINK_PLACEHOLDER = { text: 'text', url: 'url' } as const;

/** A selection that could only have been meant as a target, not as a label. */
const URL_LIKE = /^(?:[a-z][a-z\d+.-]*:|\/\/|\/|#|www\.)\S*$/i;

/**
 * Turn `[from, to)` into a markdown link, and leave the selection on whichever
 * half the author still has to type.
 *
 * Three cases, one rule ("select what is still a placeholder"):
 *  - a word selected  -> `[word](url)`, `url` selected;
 *  - a URL selected   -> `[text](that-url)`, `text` selected — pasting a link
 *    and wrapping it is the other half of this gesture, and the label is then
 *    the missing part;
 *  - nothing selected -> `[text](url)`, `text` selected.
 *
 * Pure, like every other edit here, so the CodeMirror document and a table
 * cell's `<textarea>` get exactly the same behaviour out of it.
 */
export function linkEdit(text: string, from: number, to: number): FormatEdit {
  const start = Math.max(0, Math.min(from, text.length));
  const end = Math.max(start, Math.min(to, text.length));
  const blank = blankSelection(text, start, end);
  if (blank) return blank;
  const inner = start === end ? { from: start, to: end } : trimRange(text, start, end);
  const selected = text.slice(inner.from, inner.to);

  const isUrl = selected !== '' && URL_LIKE.test(selected);
  const labelIsPlaceholder = selected === '' || isUrl;
  const label = labelIsPlaceholder ? LINK_PLACEHOLDER.text : selected;
  const target = isUrl ? selected : LINK_PLACEHOLDER.url;

  // `[label](target)` — the label starts one character in, the target three
  // characters past the end of the label.
  const labelAt = inner.from + 1;
  const targetAt = labelAt + label.length + 2;
  return {
    changes: [{ from: inner.from, to: inner.to, insert: `[${label}](${target})` }],
    selection: labelIsPlaceholder
      ? { from: labelAt, to: labelAt + label.length }
      : { from: targetAt, to: targetAt + target.length },
  };
}

/* ------------------------------------------------------ paste a link over -- */

/** Exactly one address, no whitespace and no angle brackets inside. */
const SINGLE_URL = /^https?:\/\/[^\s<>]+$/i;
/** `www.example.com` — what @codemirror/lang-markdown's own paste-as-link took, and wrote with `https://` in front. */
const WWW_URL = /^www\.[^\s<>]+$/i;
const MAILTO_URL = /^mailto:[^\s<>@]+@[^\s<>]+$/i;

/** A selection that already is an address: wrapping it would nest one address in another. */
const ADDRESS_SELECTION = /^(?:https?:\/\/|www\.|mailto:)\S+$/i;

/**
 * What a list item, quote or heading writes before its text. A selection that
 * starts on that marker (`field.select()` in a table cell does) is only ever
 * meant to cover the words after it.
 */
const LINE_PREFIX =
  /^[ \t]*(?:>[ \t]*)*(?:(?:[-*+•·◦]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|\[[ xX]\][ \t]+|#{1,6}[ \t]+)?/;

/**
 * The link target for a clipboard whose plain text is exactly ONE address
 * (surrounding whitespace and the trailing newline a terminal adds are
 * ignored); null for anything else, which is then pasted as ordinary text.
 *
 * `http(s)://…` is taken as it is. `www.…` gets `https://` in front and
 * `mailto:` stays — both are what the markdown language package's own
 * paste-as-link accepted before this took its place (see markdown-setup.ts).
 */
export function pastedUrl(clipboard: string): string | null {
  const value = clipboard.trim();
  if (MAILTO_URL.test(value)) return value;
  const target = WWW_URL.test(value) ? `https://${value}` : value;
  if (!SINGLE_URL.test(target)) return null;
  try {
    return new URL(target).hostname ? target : null;
  } catch {
    return null;
  }
}

interface InlineSpan {
  from: number;
  to: number;
  kind: 'link' | 'code';
}

const BARE_ADDRESS = /(?:https?:\/\/|www\.)[^\s<>]+/gi;
const AUTOLINK = /<(?:https?|mailto|ftp):[^\s<>]*>/gi;
const HTML_ANCHOR = /<a\s[^>]*>[\s\S]*?<\/a>/gi;
const HTML_IMAGE = /<img\b[^>]*>/gi;

/** Index just past the `)` that closes the inline link whose `[` is at `open`, or -1 when it is not one. */
function inlineLinkEnd(text: string, open: number): number {
  let depth = 0;
  let close = -1;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] === '[') depth++;
    else if (text[i] === ']' && --depth === 0) {
      close = i;
      break;
    }
  }
  if (close < 0 || text[close + 1] !== '(') return -1;
  let at = close + 2;
  // `<…>` destinations may hold parentheses; the closer comes after them.
  if (text[at] === '<') {
    const angle = text.indexOf('>', at + 1);
    if (angle < 0) return -1;
    at = angle + 1;
  }
  let parens = 1;
  for (; at < text.length; at++) {
    if (text[at] === '\\') {
      at++;
      continue;
    }
    if (text[at] === '(') parens++;
    else if (text[at] === ')' && --parens === 0) return at + 1;
  }
  return -1;
}

/** Inline code spans, links, images and bare addresses of one line, with their source ranges. */
function inlineSpans(line: string): InlineSpan[] {
  const spans: InlineSpan[] = [];
  for (let i = 0; i < line.length; ) {
    const ch = line[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let run = i;
      while (line[run] === '`') run++;
      const size = run - i;
      let close = -1;
      for (let k = run; k < line.length && close < 0; ) {
        if (line[k] !== '`') {
          k++;
          continue;
        }
        let end = k;
        while (line[end] === '`') end++;
        if (end - k === size) close = end;
        k = end;
      }
      if (close < 0) {
        i = run;
        continue;
      }
      spans.push({ from: i, to: close, kind: 'code' });
      i = close;
      continue;
    }
    if (ch === '[') {
      const end = inlineLinkEnd(line, i);
      if (end > 0) {
        spans.push({ from: i > 0 && line[i - 1] === '!' ? i - 1 : i, to: end, kind: 'link' });
        i = end;
        continue;
      }
    }
    i++;
  }
  for (const pattern of [BARE_ADDRESS, AUTOLINK, HTML_ANCHOR, HTML_IMAGE]) {
    for (const match of line.matchAll(pattern)) {
      spans.push({ from: match.index, to: match.index + match[0].length, kind: 'link' });
    }
  }
  return spans;
}

/** `[` and `]` in `label` pair up (escaped ones aside) and it does not end on a lone backslash. */
function labelIsSafe(label: string): boolean {
  let depth = 0;
  for (let i = 0; i < label.length; i++) {
    if (label[i] === '\\') {
      if (i === label.length - 1) return false;
      i++;
      continue;
    }
    if (label[i] === '[') depth++;
    else if (label[i] === ']' && --depth < 0) return false;
  }
  return depth === 0;
}

/**
 * Paste a URL over a selection: `[selected text](url)`, the way Confluence and
 * Google Docs do it, instead of replacing the text with the address.
 *
 * Returns null whenever the plain replacement is the right behaviour — the
 * caller then lets the paste through untouched:
 *  - nothing is selected, or only blanks;
 *  - the selection spans lines (a table cell value is lines too);
 *  - the selection is itself an address, or touches an existing link, image,
 *    bare address or raw HTML anchor — links never nest;
 *  - the selection is inside inline code, or cuts a code span or an emphasis
 *    pair in two (the link would straddle the markers);
 *  - the text has stray brackets that would end the label early.
 * Formatting the selection fully contains (`**bold**`) is kept as the label;
 * a selection that stops at the visible edge of a run (a table cell hides its
 * markers) is widened over the marker first. The destination is written like
 * every other link target here, through `formatLinkTarget`, so a `)` in the
 * address gets the `<…>` form.
 *
 * Pure, like every edit in this file: one rule for the CodeMirror document in
 * both modes and for a table cell's text field.
 */
export function linkOverSelectionEdit(text: string, from: number, to: number, url: string): FormatEdit | null {
  const start = Math.max(0, Math.min(from, text.length));
  const end = Math.max(0, Math.min(to, text.length));
  if (start >= end) return null;

  const lineFrom = start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1;
  const newline = text.indexOf('\n', lineFrom);
  const lineTo = newline < 0 ? text.length : newline;
  if (end > lineTo) return null;

  const line = text.slice(lineFrom, lineTo);
  const prefix = LINE_PREFIX.exec(line)?.[0].length ?? 0;
  const trimmed = trimRange(text, Math.max(start, lineFrom + prefix), end);
  if (!text.slice(trimmed.from, trimmed.to).trim()) return null;

  // The marker is blanked out, not cut: offsets stay aligned and a bullet `*`
  // can no longer pair up with an emphasis `*` further along.
  const scan = ' '.repeat(prefix) + line.slice(prefix);
  let selFrom = trimmed.from - lineFrom;
  let selTo = trimmed.to - lineFrom;

  // A table cell hides its markers, so a selection that covers the VISIBLE
  // text of a run ends at the inner edge, not past the marker. Widen it over
  // the marker: a selection reading `a **bold` was meant as `a **bold**`.
  const runs = (['bold', 'italic', 'underline', 'strike', 'highlight', 'code'] as const).flatMap((format) =>
    runsOf(scan, format),
  );
  for (const run of runs) {
    if (selTo === run.innerTo && selFrom <= run.outerFrom) selTo = run.outerTo;
    else if (selFrom === run.innerFrom && selTo >= run.outerTo) selFrom = run.outerFrom;
  }

  const label = line.slice(selFrom, selTo);
  if (ADDRESS_SELECTION.test(label) || !labelIsSafe(label)) return null;

  for (const span of inlineSpans(scan)) {
    if (span.from >= selTo || selFrom >= span.to) continue;
    if (span.kind === 'link') return null;
    if (selFrom > span.from || selTo < span.to) return null;
  }
  for (const run of runs) {
    if (run.outerFrom >= selTo || selFrom >= run.outerTo) continue;
    const inside = run.innerFrom <= selFrom && selTo <= run.innerTo;
    const whole = selFrom <= run.outerFrom && run.outerTo <= selTo;
    if (!inside && !whole) return null;
  }

  const insert = `[${label}](${formatLinkTarget(url)})`;
  const caret = lineFrom + selFrom + insert.length;
  return {
    changes: [{ from: lineFrom + selFrom, to: lineFrom + selTo, insert }],
    selection: { from: caret, to: caret },
  };
}


/* ------------------------------------------------------- status targets -- */

/** Where each `:status[…]{…}` badge of `text` sits. */
function statusSpans(text: string): { from: number; to: number }[] {
  const spans: { from: number; to: number }[] = [];
  for (let at = text.indexOf(':status['); at >= 0; at = text.indexOf(':status[', at + 1)) {
    const parsed = parseStatusAt(text.slice(at));
    if (parsed) {
      spans.push({ from: at, to: at + parsed.length });
      at += parsed.length - 1;
    }
  }
  return spans;
}

/** Widens `[from, to)` to take in every status badge it overlaps or sits inside. */
export function expandOverStatus(text: string, from: number, to: number): { from: number; to: number } {
  let start = from;
  let end = to;
  for (const span of statusSpans(text)) {
    const touches = start === end ? span.from < start && start < span.to : span.from < end && start < span.to;
    if (!touches) continue;
    start = Math.min(start, span.from);
    end = Math.max(end, span.to);
  }
  return { from: start, to: end };
}

/**
 * What the status button turns into a badge: the selection (padding stays
 * outside), widened over every inline span it covers or crosses — a selection
 * of the whole content of `==word==` takes the `==` markers with it, and an
 * existing badge is taken whole — so the directive never lands inside a span's
 * markers (the owner, 28.11.2026: a highlighted "Estimates" became
 * `==:status[ESTIMATES]==`). `label` is the covered text with the markers of the
 * spans lying inside it removed: a badge carries plain text.
 */
export function statusTarget(text: string, from: number, to: number): { from: number; to: number; label: string } {
  const picked = trimRange(text, Math.max(0, Math.min(from, text.length)), Math.max(0, Math.min(to, text.length)));
  let start = picked.from;
  let end = picked.to;
  const runs = (['bold', 'italic', 'underline', 'strike', 'highlight', 'code'] as const).flatMap((format) =>
    runsOf(text, format),
  );
  for (let changed = true; changed; ) {
    changed = false;
    for (const run of runs) {
      if (run.outerFrom >= end || start >= run.outerTo) continue; // apart
      const withinInner = run.innerFrom <= start && end <= run.innerTo;
      const coversInner = start <= run.innerFrom && end >= run.innerTo;
      const whole = start <= run.outerFrom && run.outerTo <= end;
      // A piece of the content is fine to tag inside the span; so is a selection that already holds it all.
      if ((withinInner && !coversInner) || whole) continue;
      // Covers the run's content, or crosses one of its markers: the whole run.
      const next = { from: Math.min(start, run.outerFrom), to: Math.max(end, run.outerTo) };
      if (next.from !== start || next.to !== end) {
        start = next.from;
        end = next.to;
        changed = true;
      }
    }
    const widened = expandOverStatus(text, start, end);
    if (widened.from !== start || widened.to !== end) {
      start = widened.from;
      end = widened.to;
      changed = true;
    }
  }
  // Drop the markers of runs inside the target, innermost text stays.
  const cuts: { from: number; to: number }[] = [];
  for (const run of runs) {
    if (run.outerFrom < start || run.outerTo > end) continue;
    cuts.push({ from: run.outerFrom, to: run.innerFrom }, { from: run.innerTo, to: run.outerTo });
  }
  cuts.sort((a, b) => b.from - a.from);
  const badge = parseStatusAt(text.slice(start, end));
  if (badge && badge.length === end - start) return { from: start, to: end, label: badge.label };
  let label = text.slice(start, end);
  for (const cut of cuts) label = label.slice(0, cut.from - start) + label.slice(cut.to - start);
  // A badge inside the span gives its label, not its directive (`:status\[Done\]` printed as text).
  if (label.includes(':status[')) label = label.replace(new RegExp(STATUS_IN_LABEL, 'g'), (_whole, inner: string) => unescapeStatusLabel(inner));
  return { from: start, to: end, label };
}

const STATUS_IN_LABEL = String.raw`:status\[((?:\\.|[^\]\\\n])*)\](?:\{[^}\n]*\})?`;

/* ------------------------------------------------------------ block quote -- */

const QUOTE_PREFIX = /^[ \t]*>[ \t]?/;

/** Line starts covered by `[from, to)`, the way a block command sees them. */
function lineStarts(text: string, from: number, to: number): number[] {
  const out: number[] = [];
  let at = text.lastIndexOf('\n', Math.max(0, from - 1)) + 1;
  for (;;) {
    out.push(at);
    const next = text.indexOf('\n', at);
    // The next line starts at `next + 1`; a selection that ends exactly there
    // has not reached into it, so it is not part of the block.
    if (next === -1 || next + 1 >= to) break;
    at = next + 1;
  }
  return out;
}

/**
 * Toggle `> ` over every line the selection touches. Off only when *all* of
 * them are already quoted — a partially quoted selection means the author wants
 * the rest quoted too.
 *
 * Cells never get this one: a block construct cannot live inside a pipe row.
 */
export function quoteEdit(text: string, from: number, to: number): FormatEdit {
  const starts = lineStarts(text, from, to);
  if (starts.length === 0) return NO_EDIT;

  const lines = starts.map((start) => {
    const end = text.indexOf('\n', start);
    return text.slice(start, end === -1 ? text.length : end);
  });
  const quoted = lines.every((line) => QUOTE_PREFIX.test(line));

  const changes: TextChange[] = [];
  let shiftFrom = 0;
  let shiftTo = 0;

  starts.forEach((start, index) => {
    const marker = quoted ? (QUOTE_PREFIX.exec(lines[index]) as RegExpExecArray)[0] : '> ';
    const delta = quoted ? -marker.length : marker.length;
    if (quoted) changes.push({ from: start, to: start + marker.length, insert: '' });
    else changes.push({ from: start, to: start, insert: marker });
    if (start <= from) shiftFrom += delta;
    shiftTo += delta;
  });

  const end = Math.max(0, to + shiftTo);
  return {
    changes,
    selection: { from: Math.max(0, Math.min(from + shiftFrom, end)), to: end },
  };
}
