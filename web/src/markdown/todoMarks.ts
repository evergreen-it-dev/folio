/**
 * TODO highlight — reading mode.
 *
 * Wraps every qualifying TODO in the rendered text as
 * `<span class="folio-todo" data-todo-index="N">`. N is the match's ordinal in
 * document order, and markdown/todos.ts's extractTodos() counts the SAME
 * matches in the SAME order (see its doc comment), so the panel can scroll to
 * `[data-todo-index="N"]`. Like noteIds.ts this needs a cursor, because
 * pipeline.ts renders one page in several independent segments.
 *
 * Never matched in code, strikethrough (a struck-out TODO is done) or a bare
 * URL. Without a cursor (a page embedded in another) the words are still
 * highlighted, just not numbered.
 */
import type { Element, ElementContent, Root } from 'hast';
import { findTodoOffsets, isBareAddressText, TODO_LENGTH } from '@shared/todo';

export interface TodoCursor {
  index: number;
}

export function createTodoCursor(): TodoCursor {
  return { index: 0 };
}

const SKIP_TAGS = new Set(['code', 'pre', 'del', 'script', 'style']);

function isBareAddressLink(node: Element): boolean {
  if (node.tagName !== 'a' || node.children.length !== 1) return false;
  const only = node.children[0];
  return only.type === 'text' && isBareAddressText(only.value);
}

function splitText(value: string, cursor: TodoCursor | undefined): ElementContent[] | null {
  const offsets = findTodoOffsets(value);
  if (offsets.length === 0) return null;
  const parts: ElementContent[] = [];
  let at = 0;
  for (const offset of offsets) {
    if (offset > at) parts.push({ type: 'text', value: value.slice(at, offset) });
    const properties: Element['properties'] = { className: ['folio-todo'] };
    if (cursor) {
      properties.dataTodoIndex = String(cursor.index);
      cursor.index += 1;
    }
    parts.push({
      type: 'element',
      tagName: 'span',
      properties,
      children: [{ type: 'text', value: value.slice(offset, offset + TODO_LENGTH) }],
    });
    at = offset + TODO_LENGTH;
  }
  if (at < value.length) parts.push({ type: 'text', value: value.slice(at) });
  return parts;
}

/** The list is built anew: a splice for each TODO would move the rest of a long paragraph every time. */
function walk(children: ElementContent[], cursor: TodoCursor | undefined): ElementContent[] {
  return children.flatMap((node) => {
    if (node.type === 'text') return splitText(node.value, cursor) ?? node;
    if (node.type === 'element' && !SKIP_TAGS.has(node.tagName) && !isBareAddressLink(node)) node.children = walk(node.children, cursor);
    return node;
  });
}

export function rehypeTodoMarks(cursor: TodoCursor | undefined) {
  return (tree: Root) => {
    tree.children = walk(tree.children as ElementContent[], cursor);
  };
}
