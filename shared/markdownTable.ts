/**
 * The syntax of a Markdown table's metadata line (`[//]: # (folio-table: …)`),
 * the background palette and the cell addressing it uses. Plain TS with no DOM,
 * React or CodeMirror: the editor, the reading renderer and the server's
 * Confluence import all read and write the very same grammar from here.
 *
 * Addressing in the metadata line is spreadsheet-shaped: `A1` is the first cell
 * of the first BODY row, and a header cell is written with an `H` prefix and no
 * number (`HA`, `HB`). Internally rows are numbered the way the editor numbers
 * them (`-1` = header, `0…` = body rows) and columns from 0; `cellKey` and
 * `parseCellKey` translate. The wider contract of the table syntax lives in
 * web/src/markdown/tableSyntax.ts.
 */

/* ------------------------------------------------------------- palette --- */

/**
 * The fixed background palette. Arbitrary CSS is deliberately not accepted:
 * these become class names, and the reading-mode sanitizer does not (and must
 * not) pass inline styles.
 *
 * The set is sized against the case this round is accepted on — a Confluence
 * "card" layout of five columns, each with its own pastel fill (pink, mint,
 * yellow, sky, periwinkle). `red` is that pastel pink, and `teal`/`orange`
 * round the set out so a Confluence import has a token for every fill it
 * commonly uses instead of collapsing three of them onto one colour.
 */
export const BG_TOKENS = [
  'yellow',
  'green',
  'teal',
  'blue',
  'purple',
  'red',
  'orange',
  'gray',
] as const;
export type BgToken = (typeof BG_TOKENS)[number];

/** How far a table may break out of the prose column. */
export const TABLE_DISPLAYS = ['narrow', 'medium', 'full'] as const;
export type TableDisplay = (typeof TABLE_DISPLAYS)[number];

export function isTableDisplay(value: string): value is TableDisplay {
  return (TABLE_DISPLAYS as readonly string[]).includes(value);
}

/** Written by the palette's "no background" entry; never stored. */
export const BG_NONE = 'none';

export function isBgToken(value: string): value is BgToken {
  return (BG_TOKENS as readonly string[]).includes(value);
}

/**
 * The class a background token renders as. Fixed by contract with the round-16b
 * Confluence importer, which stamps the very same class on the `<td>`s of the
 * complex (raw HTML) tables it writes — markdown.css is the single source of
 * truth for what each token looks like, in both themes.
 */
export function bgClass(token: BgToken): string {
  return `folio-bg-${token}`;
}

/* --------------------------------------------------------------- model --- */

export interface TableAttrs {
  /** Cell key (`A1`) → palette token. */
  bg: Record<string, BgToken>;
  /** 1-based column number → width (`30%` or `120px`). */
  width: Record<number, string>;
  /** Borderless page-layout columns; storage remains a valid GFM table. */
  layout?: 'columns';
  /** Table width relative to the prose column. `narrow` is the implicit default. */
  display?: TableDisplay;
}

export const EMPTY_ATTRS: TableAttrs = { bg: {}, width: {} };

export function cloneAttrs(attrs: TableAttrs): TableAttrs {
  return {
    bg: { ...attrs.bg },
    width: { ...attrs.width },
    ...(attrs.layout ? { layout: attrs.layout } : {}),
    ...(attrs.display ? { display: attrs.display } : {}),
  };
}

/** Adds a further metadata line to `attrs`, in place: a table may have thousands of them. */
export function addAttrs(attrs: TableAttrs, next: TableAttrs): void {
  Object.assign(attrs.bg, next.bg);
  Object.assign(attrs.width, next.width);
  if (next.layout) attrs.layout = next.layout;
  if (next.display) attrs.display = next.display;
}

export function hasAttrs(attrs: TableAttrs): boolean {
  return (
    Object.keys(attrs.bg).length > 0 ||
    Object.keys(attrs.width).length > 0 ||
    attrs.layout !== undefined ||
    (attrs.display !== undefined && attrs.display !== 'narrow')
  );
}

/** Row index that addresses the header row, matching editor/table/model/gfm-table.ts. */
export const HEADER_ROW = -1;

/** `0 → A`, `25 → Z`, `26 → AA`. */
export function columnLabel(col: number): string {
  let out = '';
  let n = col;
  while (n >= 0) {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}

export function columnFromLabel(label: string): number {
  let n = 0;
  for (const ch of label.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/**
 * Internal (row, col) → metadata-line key. Row 1 is the FIRST BODY ROW and the
 * header is addressed with an `H` prefix and no number (`HA`, `HB`) — the
 * addressing the round-16b Confluence importer writes, fixed by contract.
 */
export function cellKey(row: number, col: number): string {
  return row === HEADER_ROW ? `H${columnLabel(col)}` : `${columnLabel(col)}${row + 1}`;
}

/** Three letters are 18,278 columns. A few hundred would make a column of `Infinity`, on which `columnLabel` never ends. */
const BODY_KEY = /^([A-Za-z]{1,3})(\d+)$/;
const HEADER_KEY = /^[Hh]([A-Za-z]{1,3})$/;

export function parseCellKey(key: string): { row: number; col: number } | null {
  const text = key.trim();

  const head = HEADER_KEY.exec(text);
  if (head) {
    const col = columnFromLabel(head[1]);
    return col >= 0 ? { row: HEADER_ROW, col } : null;
  }

  const body = BODY_KEY.exec(text);
  if (!body) return null;
  const col = columnFromLabel(body[1]);
  const row = Number.parseInt(body[2], 10) - 1;
  if (col < 0 || !Number.isFinite(row) || row < 0) return null;
  return { row, col };
}

/* ------------------------------------------------------- metadata line --- */

/**
 * The metadata line, as a link reference definition. Kept loose on the inside
 * (spacing, order, unknown keys) and strict about values — an unreadable line
 * degrades to "this table has no metadata", never to an error.
 */
export const TABLE_ATTR_LINE = /^[ \t]*\[\/\/\]:[ \t]*#[ \t]*\((?:[ \t]*)folio-table:([^)]*)\)[ \t]*$/;

const WIDTH_VALUE = /^(\d{1,3}%|\d{1,4}px)$/;

function validWidth(value: string): string | null {
  const text = value.trim();
  if (!WIDTH_VALUE.test(text)) return null;
  if (text.endsWith('%')) {
    const n = Number.parseInt(text, 10);
    if (n < 1 || n > 100) return null;
  }
  return text;
}

export function isTableAttrLine(line: string): boolean {
  return TABLE_ATTR_LINE.test(line);
}

/** Parse one metadata line. Returns null when the line isn't one at all. */
export function parseTableAttrLine(line: string): TableAttrs | null {
  const m = TABLE_ATTR_LINE.exec(line);
  if (!m) return null;

  const attrs: TableAttrs = { bg: {}, width: {} };
  for (const section of m[1].split(';')) {
    const at = section.indexOf('=');
    if (at < 0) continue;
    const key = section.slice(0, at).trim().toLowerCase();
    const body = section.slice(at + 1).trim();

    if (key === 'layout' && body.toLowerCase() === 'columns') {
      attrs.layout = 'columns';
      continue;
    }

    if (key === 'display' && isTableDisplay(body.toLowerCase())) {
      const display = body.toLowerCase() as TableDisplay;
      if (display !== 'narrow') attrs.display = display;
      continue;
    }

    for (const entry of body.split(',')) {
      const colon = entry.indexOf(':');
      if (colon < 0) continue;
      const left = entry.slice(0, colon).trim();
      const right = entry.slice(colon + 1).trim();

      if (key === 'bg') {
        const ref = parseCellKey(left);
        const token = right.toLowerCase();
        if (ref && isBgToken(token)) attrs.bg[cellKey(ref.row, ref.col)] = token;
      } else if (key === 'w') {
        const col = Number.parseInt(left, 10);
        const width = validWidth(right);
        if (Number.isFinite(col) && col >= 1 && width) attrs.width[col] = width;
      }
    }
  }
  return attrs;
}

/** Render the metadata line, or null when there is nothing to say. */
export function formatTableAttrLine(attrs: TableAttrs): string | null {
  if (!hasAttrs(attrs)) return null;
  const parts: string[] = [];

  if (attrs.layout) parts.push(`layout=${attrs.layout}`);
  if (attrs.display && attrs.display !== 'narrow') parts.push(`display=${attrs.display}`);

  const bgKeys = Object.keys(attrs.bg).sort(compareCellKeys);
  if (bgKeys.length > 0) {
    parts.push(`bg=${bgKeys.map((key) => `${key}:${attrs.bg[key]}`).join(',')}`);
  }

  const widthCols = Object.keys(attrs.width)
    .map(Number)
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  if (widthCols.length > 0) {
    parts.push(`w=${widthCols.map((col) => `${col}:${attrs.width[col]}`).join(',')}`);
  }

  return `[//]: # (folio-table: ${parts.join('; ')})`;
}

function compareCellKeys(a: string, b: string): number {
  const left = parseCellKey(a);
  const right = parseCellKey(b);
  if (!left || !right) return a.localeCompare(b);
  return left.col - right.col || left.row - right.row;
}

/* ------------------------------------------------ lists inside a cell --- */

/** The written form of a list item inside a table cell (see tableSyntax.ts). */
export const CELL_LIST_BULLET = '•';
export const CELL_LIST_INDENT = '  ';
export const cellListOrderedMarker = (ordinal: number): string => `${ordinal}.`;
export const cellListTaskMarker = (checked: boolean): string => (checked ? '[x]' : '[ ]');
