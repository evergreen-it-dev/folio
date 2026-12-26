/**
 * Drawing the content of a cell (stage 4, step 6): the text, lists, task boxes and
 * inline marks of a cell's markdown as DOM, with its dim placeholder.
 */
import {
  HEADER_ROW,
  parseCellLine,
  parseInlineTree,
  type InlineNode,
  splitCellLines,
  type InlineTokenType,
} from '../model/gfm-table';
import { t } from '../../i18n';
import { resolvePaletteToken } from '@shared/palette';
import { statusClassNames } from '@shared/status';

/** Dim label for an empty header cell, so a fresh table never looks collapsed. */
function headerPlaceholder(col: number): string {
  return t('table.headerPlaceholder', { n: col + 1 });
}

/** How each inline token is drawn in a cell. Anything missing becomes a span. */
const INLINE_TAGS: Partial<Record<InlineTokenType, string>> = {
  code: 'code',
  strong: 'strong',
  em: 'em',
  del: 'del',
};

const INLINE_CLASSES: Partial<Record<InlineTokenType, string>> = {
  link: 'cm-md-link',
  ins: 'cm-md-ins',
  mark: 'cm-md-mark',
};

/**
 * How a cell's images are drawn: in the grid as <img> with the src resolved
 * the way the image widget resolves it (`resolveAssetSrc`). In the cell editor
 * with no `CellImages` they show as their markdown, so the editor's offsets
 * stay one to one with the text; with `atomic` the picture stands for its whole
 * source as ONE character (`imageAsOne`), except an image `revealed` says is
 * being edited, which shows its markdown.
 */
type ResolveSrc = (src: string) => string;

export interface CellImages {
  resolveSrc: ResolveSrc;
  /** The open cell's field: a picture is one non-editable character carrying its source. */
  atomic?: boolean;
  /** Atomic only: the image (line, start in that line's text) whose markdown is shown instead. */
  revealed?: (line: number, from: number) => boolean;
}

/** What one line draws its images with. */
interface LineImages {
  images?: CellImages;
  line: number;
  /** The cell editor: a backslash escape stays in the text (`\*` shows as written), so reading the field back loses none. */
  keepEscapes: boolean;
}

function renderInline(host: HTMLElement, text: string, draw?: LineImages): void {
  if (!text) {
    host.dataset.empty = 'true';
    host.appendChild(document.createTextNode(' '));
    return;
  }
  appendInlineNodes(host, parseInlineTree(text, draw?.keepEscapes), draw);
}

function cellImage(token: InlineNode, resolveSrc: ResolveSrc): HTMLImageElement {
  const img = document.createElement('img');
  img.className = 'cm-md-cell-img';
  img.src = resolveSrc(token.target ?? '');
  img.alt = token.alt ?? '';
  if (token.alt) img.title = token.alt;
  if (token.width && /^\d+(?:px)?$/.test(token.width)) img.style.width = `${parseInt(token.width, 10)}px`;
  // The sizes the image panel writes (`width="50%"`), as the page text draws them: a share of the cell.
  else if (token.width && /^(?:[1-9]|[1-9]\d|100)%$/.test(token.width)) img.style.width = token.width;
  img.loading = 'lazy';
  img.draggable = false;
  img.dataset.sourceFrom = String(token.from);
  img.dataset.sourceTo = String(token.to);
  return img;
}

/**
 * A picture in the open cell: the <img> itself, which the browser's caret and
 * Backspace/Delete already treat as one indivisible thing, carrying the image's
 * markdown for `inlineSource` to read back as is. It counts as ONE character in
 * the field's offsets (`imageAsOne`). An image with no src yet (an upload's
 * placeholder) is an <img> without a src, which draws its alt as text.
 */
function atomicImage(token: InlineNode, resolveSrc: ResolveSrc): HTMLImageElement {
  const img = cellImage(token, resolveSrc);
  img.classList.add('cm-md-cell-imgbox');
  img.removeAttribute('data-source-from');
  img.removeAttribute('data-source-to');
  if (!token.target) {
    img.removeAttribute('src');
    img.classList.add('cm-md-cell-imgpending');
  }
  img.dataset.imageSource = token.text;
  img.dataset.imageTarget = token.target ?? '';
  img.dataset.imageFrom = String(token.from);
  return img;
}

/** Draw inline nodes into `host`; a node with `children` (`**++x++**`) nests its own elements. */
function appendInlineNodes(host: HTMLElement, nodes: readonly InlineNode[], draw?: LineImages): void {
  for (const token of nodes) {
    if (token.type === 'text') {
      host.appendChild(document.createTextNode(token.text));
      continue;
    }
    if (token.type === 'image') {
      const resolveSrc = draw?.images?.resolveSrc;
      if (resolveSrc && draw?.images?.atomic && !draw.images?.revealed?.(draw.line, token.from)) {
        host.appendChild(atomicImage(token, resolveSrc));
      } else if (resolveSrc && !draw?.images?.atomic && token.target) {
        host.appendChild(cellImage(token, resolveSrc));
      } else if (resolveSrc && !draw?.images?.atomic) {
        // No src yet (an upload's placeholder): its alt, quietly.
        const pending = document.createElement('span');
        pending.className = 'cm-md-cell-imgsrc';
        pending.textContent = token.alt ?? '';
        host.appendChild(pending);
      } else {
        const source = document.createElement('span');
        source.className = 'cm-md-cell-imgsrc';
        source.dataset.sourceFrom = String(token.from);
        source.dataset.sourceTo = String(token.to);
        source.textContent = token.text;
        host.appendChild(source);
      }
      continue;
    }
    const node = document.createElement(INLINE_TAGS[token.type] ?? 'span');
    node.dataset.sourceFrom = String(token.from);
    node.dataset.sourceTo = String(token.to);
    const cls = INLINE_CLASSES[token.type];
    if (cls) node.className = cls;
    if (token.type === 'link' && token.target !== undefined) node.dataset.target = token.target;
    if (token.type === 'mark' && token.color) {
      // The name is kept as written so the cell writes it back verbatim, even
      // one outside the palette (that one draws in the default colour, as in reading).
      const canonical = resolvePaletteToken(token.color);
      if (canonical) node.classList.add(`cm-md-mark--${canonical}`);
      node.dataset.color = token.color;
    }
    if (token.type === 'status') node.className = statusClassNames(token.color).join(' ');
    if (token.children) appendInlineNodes(node, token.children, draw);
    else node.textContent = token.text;
    host.appendChild(node);
  }
}

/**
 * Cells *display* inline markdown and the small line structures; editing always
 * works on the raw text. Each rendered line carries its index so a click can be
 * mapped back to an offset in the cell's text.
 *
 * Round 28 draws a run of list lines as a REAL `<ul>`/`<ol>` tree, nested the
 * way the file's two-space indents say — that is the round's visible half: the
 * owner's complaint was that a cell holding a list *looked* like one line of
 * text with dashes in it. Bullets, numbering and each level's glyph now come
 * from the browser, which also means the depth is not capped by however many
 * indent rules the stylesheet happens to carry.
 *
 * Every item still keeps the flat `.cm-md-cell-line` identity (`data-line`,
 * `data-kind`, `data-indent`) it had before the tree: that is what maps a click
 * back to an offset in the raw text (`caretFromPoint`) and what the checkbox
 * uses to address its own line.
 */
export function renderCell(
  host: HTMLElement,
  raw: string,
  row: number,
  col: number,
  onToggleTask: (line: number) => void,
  /** The cell editor's own surface: its text carries `> ` quote markers, which a stored line never does. */
  editing = false,
  /** Draws images as <img> (the grid, or atomic in the field); absent, they show as their markdown. */
  images?: CellImages,
): void {
  if (!raw) {
    if (row === HEADER_ROW) {
      const hint = document.createElement('span');
      hint.className = 'cm-md-cell-placeholder';
      hint.textContent = headerPlaceholder(col);
      host.appendChild(hint);
    } else {
      host.appendChild(document.createTextNode(' '));
    }
    return;
  }

  /** Lists currently open, outermost first: `stack[i]` holds depth `i + 1`. */
  const stack: { list: HTMLElement; ordered: boolean }[] = [];

  /** A nested list belongs INSIDE the item above it, the way HTML nests lists. */
  const openList = (ordered: boolean, start: number): void => {
    const list = document.createElement(ordered ? 'ol' : 'ul');
    list.className = 'cm-md-cell-list';
    if (ordered && Number.isFinite(start) && start !== 1) list.setAttribute('start', String(start));

    const parent = stack.length > 0 ? stack[stack.length - 1].list : null;
    const last = parent?.lastElementChild;
    (last?.tagName === 'LI' ? (last as HTMLElement) : (parent ?? host)).appendChild(list);
    stack.push({ list, ordered });
  };

  /** The list an item of this depth goes in, opening/closing lists to get there. */
  const listAt = (depth: number, ordered: boolean, start: number): HTMLElement => {
    while (stack.length > depth) stack.pop();
    // A number after a bullet at the same depth starts a new list rather than
    // continuing one that would then have two kinds of marker in it.
    if (stack.length === depth && stack[depth - 1].ordered !== ordered) stack.pop();
    while (stack.length < depth) openList(ordered && stack.length === depth - 1, start);
    return stack[stack.length - 1].list;
  };

  splitCellLines(raw).forEach((source, index) => {
    const parsed = parseCellLine(source, editing);
    const item = parsed.kind === 'bullet' || parsed.kind === 'task' || parsed.kind === 'ordered';
    const heading = /^heading([1-3])$/.exec(parsed.kind);
    const line = document.createElement(item ? 'li' : heading ? `h${heading[1]}` : 'div');
    line.className = 'cm-md-cell-line';
    line.dataset.line = String(index);
    line.dataset.kind = parsed.kind;
    if (parsed.marker) line.dataset.marker = parsed.marker;
    if (parsed.indent > 0) line.dataset.indent = String(parsed.indent);

    if (parsed.kind === 'task') {
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'cm-md-cell-check';
      box.checked = parsed.checked;
      box.setAttribute('aria-label', t(parsed.checked ? 'task.done' : 'task.notDone'));
      box.addEventListener('mousedown', (event) => event.stopPropagation());
      box.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        onToggleTask(index);
      });
      line.appendChild(box);
    }

    const text = document.createElement('span');
    text.className = 'cm-md-cell-text';
    renderInline(text, parsed.text, { images, line: index, keepEscapes: editing });
    line.appendChild(text);

    if (!item) {
      // A paragraph line ends every list above it — what follows is a new one.
      stack.length = 0;
      host.appendChild(line);
      return;
    }
    // A checklist item is a bullet as far as the tree is concerned; its box
    // replaces the marker (the stylesheet takes it off), like GFM's own.
    // Cap rendered DOM nesting at 32 levels while leaving the stored Markdown indent untouched.
    listAt(
      Math.min(parsed.indent, 31) + 1,
      parsed.kind === 'ordered',
      Number.parseInt(parsed.marker.trimStart(), 10),
    ).appendChild(line);
  });
}
