/**
 * The one-time hint for the moved «Personal settings» (owner request
 * 18.12.2026): the user menu now groups them under «Account». Each step is anchored to an element by a
 * `data-tour="…"` attribute that the component owning that element carries;
 * a step whose anchor is not in the DOM (sidebar collapsed, right panel
 * hidden, a small screen) is skipped.
 */
export interface WhatsNewStep {
  id: string;
  /** CSS selector; the FIRST visible match is used. */
  selector: string;
  /** Key under `whatsNew.steps` in the `app` namespace. */
  i18nKey: 'accountMenu';
  /** Which side of the anchor its tag sits on (the tag's arrow points back at the anchor). */
  side: 'right' | 'left' | 'below' | 'belowLeft';
}

export const WHATS_NEW_STORAGE_KEY = 'folio:whats-new:2026-12-account-menu';

/** Window event: `openWhatsNewTour()` dispatches it, and the mounted hint shows again. */
export const WHATS_NEW_OPEN_EVENT = 'folio:whats-new-open';

export const WHATS_NEW_STEPS: WhatsNewStep[] = [
  { id: 'account-menu', selector: '[data-tour="user-menu"]', i18nKey: 'accountMenu', side: 'right' },
];

/** First match of `selector` that actually takes up space (display:none / hidden panels have a 0x0 rect). */
export function findVisibleAnchor(selector: string): HTMLElement | null {
  const nodes = document.querySelectorAll<HTMLElement>(selector);
  for (const el of Array.from(nodes)) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return el;
  }
  return null;
}

export function hasSeenWhatsNew(): boolean {
  try {
    return window.localStorage.getItem(WHATS_NEW_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function markWhatsNewSeen(): void {
  try {
    window.localStorage.setItem(WHATS_NEW_STORAGE_KEY, '1');
  } catch {
    // Storage unavailable: the tour may show again next load; harmless.
  }
}

/** Window event: the user opened the user menu themselves, so the hint is done. */
export const WHATS_NEW_DISMISS_EVENT = 'folio:whats-new-dismiss';

/** Mark the hint seen and close it if it is on screen (the user found the menu on their own). */
export function dismissWhatsNew(): void {
  markWhatsNewSeen();
  window.dispatchEvent(new CustomEvent(WHATS_NEW_DISMISS_EVENT));
}

/** Reopen the tour later (e.g. from a help menu), regardless of the «seen» flag. */
export function openWhatsNewTour(): void {
  window.dispatchEvent(new CustomEvent(WHATS_NEW_OPEN_EVENT));
}
