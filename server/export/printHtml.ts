/** Markdown to the HTML of the print document. Runs in the export thread (exportWorker.ts), so it reads no files. */
import type { Root as HtmlRoot } from 'hast';
import rehypeRaw from 'rehype-raw';
import rehypeStringify from 'rehype-stringify';
import remarkRehype from 'remark-rehype';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { parseMarkdownAstAsync } from '../markdownAst.js';
import { rehypeHighlight } from '../../shared/highlight.js';
import { remarkOfm } from '../../shared/ofm/remark.js';
import { remarkStatusInText } from '../../shared/status.js';
import { remarkTablePadding } from '../../shared/tablePadding.js';
import { remarkImageSize } from './imageSize.js';

/**
 * The stringifier leaves `<` and `>` in attributes as they are. The patterns below take the first `>` for the end of a tag,
 * so both are written as references: noncharacters stand for them until the text is there.
 */
function rehypeEscapeAttributes() {
  const hide = <T>(value: T) => (typeof value === 'string' ? value.replace(/</g, '\uFDD0').replace(/>/g, '\uFDD1') : value);
  return (tree: HtmlRoot): void =>
    visit(tree, 'element', ({ properties }) => {
      for (const [name, value] of Object.entries(properties)) properties[name] = Array.isArray(value) ? value.map(hide) : hide(value);
    });
}

// Runs on the tree of parseMarkdownAstAsync (GFM and `++underline++`).
const processor = unified()
  // Obsidian-flavoured markdown (shared/ofm/remark.ts, export mode): `[[wikilink]]` -> its text, `![[Note]]` ->
  // "[embedded: Note]", a callout -> a quote headed by its title, `%%comments%%` and `^block-ids` gone,
  // `$tex$` -> the TeX in code. Plain mdast out, so nothing below needs to know Obsidian.
  .use(remarkOfm, { mode: 'export' })
  // shared/status.ts: `:status[Text]{color=…}` -> a coloured `<span class="folio-status …">`
  // (this pipeline has no remark-directive, so the tag is still plain text here).
  .use(remarkStatusInText)
  // `![alt|200](url)` / `|200x100` (Obsidian image size) -> an inline width/height on the <img>.
  .use(remarkImageSize)
  .use(remarkTablePadding)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(rehypeRaw)
  // shared/highlight.ts: `==text==`/`==text=={.token}` -> `<mark
  // class="folio-hl folio-hl-<token>">`; after rehype-raw (so legacy
  // `<mark>` HTML is already a real element and is left untouched — see
  // rehypeHighlight's own doc comment) and before stringify.
  .use(rehypeHighlight)
  .use(rehypeEscapeAttributes)
  .use(rehypeStringify, { allowDangerousHtml: true });

export async function markdownToHtml(markdown: string): Promise<string> {
  const tree = await processor.run(await parseMarkdownAstAsync(markdown, undefined, true), markdown);
  return processor.stringify(tree, markdown).replace(/\uFDD0/g, '&lt;').replace(/\uFDD1/g, '&gt;');
}

/**
 * Raw HTML in a page body is authored by people who can already write to the
 * space's git repo, so this is not a trust boundary in the way css.ts is —
 * but a headless browser is still a browser, so what is plainly executable is
 * dropped. This is tidying, not the control: it knows neither every way to run
 * a script nor the board SVGs inlined after it. JavaScript is off on the page
 * pdf.ts prints, and the HTTP routes send printHeaders().
 */
function stripExecutable(html: string): string {
  return html
    .replace(/<\s*script\b[\s\S]*?<\s*\/\s*script\s*>/gi, '')
    .replace(/<\s*script\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

/** Tags a table as "wide" so the stylesheet above can shrink it. Threshold picked at the point A4 stops fitting comfortably. */
const WIDE_TABLE_COLUMNS = 6;
function markWideTables(html: string): string {
  return html.replace(/<table>([\s\S]*?)<\/table>/gi, (whole, inner: string) => {
    const firstRow = /<tr>([\s\S]*?)<\/tr>/i.exec(inner);
    const columns = firstRow ? (firstRow[1].match(/<t[hd]\b/gi) ?? []).length : 0;
    return columns >= WIDE_TABLE_COLUMNS ? whole.replace('<table>', '<table class="folio-wide">') : whole;
  });
}

/** The body of the print document, before the pictures are put in. */
export async function printBody(markdown: string): Promise<string> {
  return markWideTables(stripExecutable(await markdownToHtml(markdown)));
}
