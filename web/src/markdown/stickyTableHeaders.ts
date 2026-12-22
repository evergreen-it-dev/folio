/**
 * The horizontal scroller is the nearest scroll container for sticky cells.
 * As the page scrolls past the table, move the sticky inset to the visible
 * page edge. The browser keeps the original thead above the rows during
 * internal scrolling and editing.
 */
export function trackTableHeaders(root: HTMLElement, selector: string) {
  let frame = 0;
  const measure = () => {
    frame = 0;
    const boxes = root.querySelectorAll<HTMLElement>(selector);
    if (!boxes.length) return;
    let top = 0;
    for (let node = root.parentElement; node; node = node.parentElement) {
      if (/^(auto|scroll|hidden|clip)$/.test(getComputedStyle(node).overflowY)) {
        top = Math.max(top, node.getBoundingClientRect().top + node.clientTop);
      }
    }

    const updates = [];
    for (const box of boxes) {
      const rect = box.getBoundingClientRect();
      if (!rect.height || rect.bottom <= top || rect.top >= window.innerHeight) continue;
      const head = box.querySelector('thead');
      if (!head) continue;
      const scale = rect.height / box.offsetHeight || 1;
      const offset = Math.min(Math.max(0, (top - rect.top) / scale), Math.max(0, box.clientHeight - head.offsetHeight));
      const pin = box.querySelector<HTMLElement>(':scope > [data-table-pin]');
      updates.push({ head, offset, pin, shift: box.scrollTop + offset });
    }
    for (const { head, offset, pin, shift } of updates) {
      const value = offset + 'px';
      if (head.style.getPropertyValue('--folio-header-top') !== value) head.style.setProperty('--folio-header-top', value);
      if (pin) pin.style.translate = '0 ' + shift + 'px';
    }
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(measure);
  };
  const scroll = (event: Event) => {
    const target = event.target;
    if (target === document || (target instanceof Element && (target.contains(root) || root.contains(target)))) schedule();
  };
  window.addEventListener('scroll', scroll, true);
  window.addEventListener('resize', schedule);
  const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
  resize?.observe(root);
  schedule();
  return {
    schedule,
    destroy() {
      window.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', schedule);
      resize?.disconnect();
      cancelAnimationFrame(frame);
    },
  };
}
