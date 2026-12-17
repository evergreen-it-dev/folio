/**
 * Channel from the pinned top toolbar to a focused table cell. The cell field
 * lives outside CodeMirror's selection model, so a toolbar button that ran
 * against the view would edit the document under the table instead of the
 * cell. The toolbar dispatches this event on the focused cell field when there
 * is one; table/ui/session.ts listens.
 */
import type { FieldFormatCommand } from './format-bar';

export type CellCommand = 'bullet' | 'ordered' | 'task' | 'code' | 'heading1' | 'heading2' | 'heading3' | 'quote' | FieldFormatCommand;

export const CELL_COMMAND_EVENT = 'folio-cell-command';

/** The focused cell field (a `.cm-md-cellinput`), if focus is in one. */
export function focusedCellField(): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement ? active.closest<HTMLElement>('.cm-md-cellinput') : null;
}

/** Block ids that have a cell meaning, mapped to their command. */
const CELL_COMMANDS: Record<string, CellCommand> = { list: 'bullet', ordered: 'ordered', task: 'task', code: 'code', heading1: 'heading1', heading2: 'heading2', heading3: 'heading3', quote: 'quote' };

/** Runs `id` on the focused cell. Returns true when a cell had focus (handled or deliberately ignored). */
export function runCellCommand(id: string): boolean {
  const field = focusedCellField();
  if (!field) return false;
  const command = CELL_COMMANDS[id];
  if (command) field.dispatchEvent(new CustomEvent(CELL_COMMAND_EVENT, { detail: command }));
  return true;
}

/** Toolbar button ids that act on a focused cell; every other block button is inert there. */
export const CELL_COMMAND_IDS: readonly string[] = Object.keys(CELL_COMMANDS);

/** Sends an inline-format command (bold, link, clear…) to the focused cell; false when no cell has focus. */
export function runCellFormat(command: FieldFormatCommand): boolean {
  const field = focusedCellField();
  if (!field) return false;
  field.dispatchEvent(new CustomEvent(CELL_COMMAND_EVENT, { detail: command }));
  return true;
}
