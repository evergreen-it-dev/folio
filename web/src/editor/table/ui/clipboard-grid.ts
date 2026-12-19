import { parseDelimitedRows } from '@shared/tables/csv';

/** Read cell text only. Clipboard markup stays in an inert template. */
function htmlGrid(html: string): string[][] | null {
  if (!/<table[\s>]/i.test(html)) return null;
  const template = document.createElement('template');
  template.innerHTML = html;
  const table = template.content.querySelector('table');
  if (!table) return null;
  for (const el of table.querySelectorAll('script, style')) el.remove();
  for (const br of table.querySelectorAll('br')) br.replaceWith('\n');
  const grid: string[][] = [];
  for (const row of table.rows) {
    const cells: string[] = [];
    for (const cell of row.cells) {
      // Merged cells alone cannot give unambiguous coordinates without TSV.
      if (cell.colSpan !== 1 || cell.rowSpan !== 1) return [];
      cells.push(cell.textContent ?? '');
    }
    grid.push(cells);
  }
  return grid;
}

/** Some clients supply only HTML. Read it without loading images. */
export function clipboardText(data: DataTransfer): string {
  const plain = data.getData('text/plain');
  if (plain) return plain;
  const html = data.getData('text/html');
  if (!html) return '';
  const template = document.createElement('template');
  template.innerHTML = html;
  const root = template.content;
  for (const el of root.querySelectorAll('script, style, noscript, template')) el.remove();
  for (const img of root.querySelectorAll('img')) img.replaceWith(img.alt);
  for (const br of root.querySelectorAll('br')) br.replaceWith('\n');
  for (const block of root.querySelectorAll('div, p, li, blockquote, pre')) {
    if (block.previousSibling) block.before('\n');
    if (block.nextSibling?.nodeType === Node.TEXT_NODE) block.after('\n');
  }
  return (root.textContent ?? '').trim();
}

/**
 * In an open cell, plain multiline text stays in that cell.
 * In a selected range each line occupies a separate cell in the column.
 */
export function clipboardGrid(data: DataTransfer, range: boolean): string[][] | null {
  const tsv = data.getData('text/tab-separated-values');
  const text = tsv || data.getData('text/plain') || '';
  const html = data.getData('text/html') || '';
  if (!tsv && html && !/<table[\s>]/i.test(html) && /<(?:div|p|span|br|li|pre|blockquote)[\s/>]/i.test(html)) {
    // Line breaks in a message must not overwrite adjacent table rows.
    const message = range && clipboardText(data);
    return message ? [[message]] : null;
  }
  if (!tsv && !text.includes('\t')) {
    const grid = htmlGrid(html);
    if (grid) return grid;
    if (range && !text && html) {
      const value = clipboardText(data);
      return value ? [[value]] : null;
    }
    if (!range || !text) return null;
    if (!/[\r\n]/.test(text)) return [[text]];
  }
  const rows = parseDelimitedRows(text, '\t');
  // An indentation tab in an ordinary paragraph does not make it a grid.
  if (!range && !tsv && rows.some((row) => row.length !== rows[0].length)) return null;
  return rows;
}
