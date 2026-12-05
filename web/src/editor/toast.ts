/**
 * Minimal transient message shown over the editor when a widget refuses to
 * write (block deleted remotely, source no longer parses, …). Deliberately DOM
 * only: widgets need it from contexts where no React tree is available.
 */
import type { EditorView } from '@codemirror/view';

const TIMEOUT_MS = 4000;
/** A toast with a button stays longer: there is something to do about it. */
const ACTION_TIMEOUT_MS = 15000;

/** A button on a toast, e.g. "Copy text" for a draft that has nowhere to go. */
export interface ToastAction {
  label: string;
  run: () => void;
}

export function showToast(view: EditorView, message: string, action?: ToastAction): void {
  const host = view.dom.closest('.folio-editor') ?? view.dom;
  const existing = host.querySelector('.folio-editor__toast');
  if (existing) existing.remove();

  const toast = document.createElement('div');
  toast.className = 'folio-editor__toast';
  toast.setAttribute('role', 'status');
  toast.textContent = message;
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'folio-editor__toast-action';
    button.textContent = action.label;
    button.addEventListener('click', () => {
      action.run();
      toast.remove();
    });
    toast.append(' ', button);
  }
  host.appendChild(toast);

  setTimeout(() => toast.remove(), action ? ACTION_TIMEOUT_MS : TIMEOUT_MS);
}
