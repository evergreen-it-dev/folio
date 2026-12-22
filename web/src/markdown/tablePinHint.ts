import { t } from './i18n/register';

let active: { button: HTMLButtonElement; refresh: () => void; close: () => void } | undefined;

/** Render outside the panel because both the table and the panel clip overflow. */
function show(button: HTMLButtonElement) {
  if (active?.button === button) return;
  active?.close();
  const tip = document.createElement('div');
  tip.setAttribute('role', 'tooltip');
  tip.className = 'folio-table-pin-hint';
  const heading = document.createElement('strong');
  const description = document.createElement('div');
  tip.append(heading, description);
  document.body.append(tip);

  const refresh = () => {
    heading.textContent = button.getAttribute('aria-label');
    description.textContent = button.getAttribute('aria-description');
    const rect = button.getBoundingClientRect();
    const { width, height } = tip.getBoundingClientRect();
    const left = rect.left + (rect.width - width) / 2;
    tip.style.left = Math.max(8, Math.min(left, document.documentElement.clientWidth - width - 8)) + 'px';
    const below = rect.bottom + 6;
    tip.style.top = (below + height + 8 <= window.innerHeight ? below : Math.max(8, rect.top - height - 6)) + 'px';
  };

  const events = new AbortController();
  const close = () => {
    events.abort();
    observer.disconnect();
    tip.remove();
    active = undefined;
  };
  // An edit can remove the widget without firing mouseleave.
  const observer = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) close();
  });
  observer.observe(button);
  const { signal } = events;
  window.addEventListener('scroll', close, { capture: true, signal });
  window.addEventListener('resize', close, { signal });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') close();
  }, { capture: true, signal });
  active = { button, refresh, close };
  refresh();
}

export function attachTablePinHint(button: HTMLButtonElement): void {
  const hide = () => {
    if (active?.button === button) active.close();
  };
  button.addEventListener('mouseenter', () => show(button));
  button.addEventListener('focus', () => show(button));
  button.addEventListener('mouseleave', hide);
  button.addEventListener('blur', hide);
}

export function updateTablePinButton(button: HTMLButtonElement, pinned: boolean): void {
  const label = pinned ? t('table.unpinScroll') : t('table.pinScroll');
  const caption = button.querySelector('span');
  if (caption) caption.textContent = label;
  button.setAttribute('aria-pressed', String(pinned));
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-description', pinned ? t('table.unpinHint') : t('table.pinHint'));
  if (active?.button === button) active.refresh();
}
