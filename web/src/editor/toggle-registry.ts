/**
 * The hook callout-select.ts uses to fold a toggle. toggle-fold.ts registers
 * itself here; a direct import between the two closes a cycle through
 * live-preview, so this module imports nothing.
 */
import type { EditorView } from '@codemirror/view';

let folder: ((view: EditorView, from: number) => void) | null = null;

export function registerToggleFolder(fn: (view: EditorView, from: number) => void): void {
  folder = fn;
}

export function foldToggleAt(view: EditorView, from: number): void {
  folder?.(view, from);
}
