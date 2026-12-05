import type { Nodes, RootContent, Table } from 'mdast';
import { parseMarkdownAst } from './markdownAst.js';

const SOURCE_LIMIT = 6000;

export function previewText(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'image' || node.type === 'imageReference') return node.alt ?? '';
  if (node.type === 'break') return ' ';
  if (!('children' in node)) return '';
  const separator = node.type === 'blockquote' || node.type === 'listItem' || node.type === 'list' ? ' ' : '';
  return node.children.map(previewText).join(separator).replace(/\s+/g, ' ').trim();
}

export function previewBlocks(markdown: string, title: string): RootContent[] {
  let source = markdown.slice(0, SOURCE_LIMIT).replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?=\r?\n|$)/, '');
  if (markdown.length > SOURCE_LIMIT && source.includes('\n')) source = source.slice(0, source.lastIndexOf('\n'));
  const blocks = parseMarkdownAst(source).children;
  const first = blocks[0];
  if (first?.type === 'heading' && first.depth === 1 && previewText(first) === title) return blocks.slice(1);
  return blocks;
}

export function previewTableRows(table: Table): string[][] {
  const rows = table.children.map((row) => row.children.map(previewText));
  return rows[0]?.every((cell) => !cell) ? rows.slice(1) : rows;
}

export function previewDescription(markdown: string, title: string): string {
  const parts: string[] = [];
  let length = 0;
  for (const block of previewBlocks(markdown, title)) {
    const text = block.type === 'table'
      ? previewTableRows(block).slice(0, 3).map((row) => row.filter(Boolean).join(': ')).filter(Boolean).join(' · ')
      : previewText(block);
    if (!text) continue;
    parts.push(text);
    length += text.length + 1;
    if (length >= 180) break;
  }
  const text = parts.join(' ');
  const chars = Array.from(text);
  if (chars.length <= 180) return text;
  const prefix = chars.slice(0, 180).join('');
  const space = prefix.lastIndexOf(' ');
  return `${space > 108 ? prefix.slice(0, space) : prefix}…`;
}
