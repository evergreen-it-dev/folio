/**
 * The bar under the grid: add menu, width menu, pin and source buttons
 * (stage 4, step 6).
 */
import {
  HEADER_ROW,
  insertColumn,
  insertRow,
  setTableDisplay,
  type GfmTable,
  type TableDisplay,
} from '../model/gfm-table';
import { t } from '../../i18n';
import { createIcon, type IconName } from '../../icons';
import { isTablePinned, toggleTablePinned } from '../../../markdown/tablePin';
import { openMenu, type MenuHandle } from '../../popup-menu';
import type { TableHost } from '../host';
import { applyEdit, gridSize } from './edit';

/**
 * One stable toolbar under the grid instead of a floating overlay: it cannot
 * cover a header cell or the column controls, and it does not jump around as
 * the table grows.
 */
export function buildBar(host: TableHost, wrap: HTMLElement, table: GfmTable): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'cm-md-table-bar';

  const addRowAtEnd = () =>
    applyEdit(host, wrap, (table) => insertRow(table, table.rows.length - 1), {
      focus: { row: gridSize(wrap).rows, col: 0 },
    });
  const addColumnAtEnd = () =>
    applyEdit(host, wrap, (table) => insertColumn(table, table.header.length - 1), {
      focus: { row: HEADER_ROW, col: gridSize(wrap).cols },
    });

  // One icon-only "+" instead of two labelled buttons: a narrow table used to
  // crush "Row"/"Column" letter by letter.
  const add = menuButton('plus', t('table.addMenu'), null, (anchor, onClose) =>
    openMenu({
      returnFocusTo: host.returnFocusTo,
      ...menuAnchor(anchor),
      onClose,
      ariaLabel: t('table.addMenu'),
      items: [
        { label: t('table.addRow'), icon: 'plus', onSelect: addRowAtEnd },
        { label: t('table.addColumn'), icon: 'plus', onSelect: addColumnAtEnd },
      ],
    }),
  );
  add.classList.add('cm-md-table-addbtn');
  bar.appendChild(add);

  const spacer = document.createElement('span');
  spacer.className = 'cm-md-table-bar__spacer';
  bar.appendChild(spacer);

  const current = table.attrs?.display ?? 'narrow';
  const widths: Array<{ display: TableDisplay; icon: IconName; label: string }> = [
    { display: 'narrow', icon: 'widthNarrow', label: t('table.widthNarrow') },
    { display: 'medium', icon: 'widthMedium', label: t('table.widthMedium') },
    { display: 'full', icon: 'widthFull', label: t('table.widthFull') },
  ];
  const active = widths.find((w) => w.display === current) ?? widths[0];
  const widthBtn = menuButton(active.icon, `${t('table.widthGroup')}: ${active.label}`, active.label, (anchor, onClose) =>
    openMenu({
      returnFocusTo: host.returnFocusTo,
      ...menuAnchor(anchor),
      onClose,
      ariaLabel: t('table.widthGroup'),
      items: widths.map(({ display, icon, label }) => ({
        label,
        icon,
        selected: current === display,
        onSelect: () => {
          if (current !== display) applyEdit(host, wrap, (next) => setTableDisplay(next, display));
        },
      })),
    }),
  );
  widthBtn.classList.add('cm-md-table-widthbtn');
  bar.appendChild(widthBtn);

  bar.appendChild(pinButton(host, wrap));
  const sourceBtn = barButton('code', t('table.source'), t('table.sourceTitle'), () =>
    host.revealSource(wrap),
  );
  sourceBtn.classList.add('cm-md-table-sourcebtn');
  sourceBtn.setAttribute('aria-label', t('table.sourceTitle'));
  bar.appendChild(sourceBtn);
  return bar;
}

/* ------------------------------------------------------------- pin/scroll -- */

/** 0-based index of this table among the page's tables, or null while the
 * widget is not in the document yet (`toDOM` runs detached). */
function tableOrdinal(host: TableHost, wrap: HTMLElement): number | null {
  if (!wrap.isConnected) return null;
  try {
    return host.tableIndexAt(host.positionOf(wrap));
  } catch {
    return null;
  }
}

function pinKey(host: TableHost, wrap: HTMLElement): { pageId: string; index: number } | null {
  const pageId = host.pageContext().pageId;
  const index = tableOrdinal(host, wrap);
  return pageId && index !== null ? { pageId, index } : null;
}

/** Stamps `data-pinned` (CSS turns it into the capped inner scroller with a
 * sticky header) and mirrors it on the bar button. Pinned is the default. */
export function syncPinned(host: TableHost, wrap: HTMLElement): void {
  const apply = () => {
    const key = pinKey(host, wrap);
    const pinned = key ? isTablePinned(key.pageId, key.index) : true;
    setPinned(wrap, pinned);
  };
  apply();
  // First render is detached: resolve the stored choice once it is in the doc.
  if (!wrap.isConnected) requestAnimationFrame(apply);
}

function setPinned(wrap: HTMLElement, pinned: boolean): void {
  wrap.dataset.pinned = String(pinned);
  const button = wrap.querySelector<HTMLButtonElement>('.cm-md-table-pinbtn');
  if (!button) return;
  const label = pinned ? t('table.unpinScroll') : t('table.pinScroll');
  button.setAttribute('aria-pressed', String(pinned));
  button.setAttribute('aria-label', label);
  button.title = label;
}

function pinButton(host: TableHost, wrap: HTMLElement): HTMLButtonElement {
  const button = barButton('pin', t('table.pinScroll'), t('table.pinScroll'), () => {
    const key = pinKey(host, wrap);
    const pinned = key ? toggleTablePinned(key.pageId, key.index) : wrap.dataset.pinned !== 'true';
    setPinned(wrap, pinned);
  });
  button.classList.add('cm-md-table-pinbtn');
  // Icon-only: the bar is already busy and the label lives in title/aria-label.
  button.querySelector('span')?.remove();
  return button;
}

/** Where a menu hangs off its button: just under the button's left edge. */
function menuAnchor(button: HTMLElement): { x: number; y: number } {
  const rect = button.getBoundingClientRect();
  return { x: rect.left, y: rect.bottom + 4 };
}

/**
 * A bar button that opens a popup menu. `text` is the optional short label
 * (hidden by CSS when the bar is tight); the chevron marks it as a dropdown.
 */
function menuButton(
  icon: IconName,
  label: string,
  text: string | null,
  open: (anchor: HTMLButtonElement, onClose: () => void) => MenuHandle,
): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'cm-md-table-barbtn cm-md-table-menubtn';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  button.appendChild(createIcon(icon));
  if (text) {
    const span = document.createElement('span');
    span.className = 'cm-md-table-barbtn__text';
    span.textContent = text;
    button.appendChild(span);
  }
  button.appendChild(createIcon('chevronDown'));
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    button.setAttribute('aria-expanded', 'true');
    open(button, () => button.setAttribute('aria-expanded', 'false'));
  });
  return button;
}

function barButton(
  icon: IconName,
  label: string,
  title: string,
  onClick: () => void,
): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'cm-md-table-barbtn';
  button.title = title;
  button.appendChild(createIcon(icon));
  const text = document.createElement('span');
  text.textContent = label;
  button.appendChild(text);
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });
  return button;
}
