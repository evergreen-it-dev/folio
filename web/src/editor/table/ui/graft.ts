/**
 * Redrawing a grid around an open cell's field (stage 4, step 9).
 *
 * A focused element that is taken out of the page loses focus, and a text
 * composition with it, even if it is put back at once. So when a collaborator's
 * edit redraws the grid while someone is typing in a cell, the field and every
 * element above it (the scroll box, the frame, the table, the row, the cell)
 * stay where they are, and only what hangs around that path is replaced by
 * what the new drawing has: rows before and after, cells left and right,
 * the cell's own rendering under the field.
 */

/** Make `old` carry the attributes of `fresh`, and no others. */
function syncAttributes(old: Element, fresh: Element): void {
  for (const attr of [...old.attributes]) if (!fresh.hasAttribute(attr.name)) old.removeAttribute(attr.name);
  for (const attr of [...fresh.attributes]) if (old.getAttribute(attr.name) !== attr.value) old.setAttribute(attr.name, attr.value);
}

/**
 * Make `parent`'s children `target`, in order, without ever moving `keep`
 * (a child of `parent` that must stay in the page as it is).
 */
function setChildren(parent: Element, target: Node[], keep: Node): void {
  for (const child of [...parent.childNodes]) if (child !== keep) parent.removeChild(child);
  let before: Node | null = keep.parentNode === parent ? keep : null;
  for (const node of target) {
    if (node === keep) before = keep.nextSibling;
    else parent.insertBefore(node, before);
  }
}

/** The elements from `root` down to `el`, or null when `el` is not inside `root`. */
function pathTo(el: Element, root: Element): Element[] | null {
  const path: Element[] = [];
  for (let node: Element | null = el; node; node = node.parentElement) {
    path.unshift(node);
    if (node === root) return path;
  }
  return null;
}

/**
 * Puts the drawing in `fresh` (a new scroll box, built off-page) into the one
 * on the page, `old`, keeping `field` (inside the cell `oldCell`) in the page.
 * `freshCell` is the cell of `fresh` that corresponds to `oldCell`. Returns
 * false, having touched nothing, when the two drawings do not have the same
 * nesting down to that cell.
 */
export function graftAroundField(
  old: Element,
  fresh: Element,
  oldCell: Element,
  freshCell: Element,
  field: Element,
): boolean {
  const from = pathTo(oldCell, old);
  const to = pathTo(freshCell, fresh);
  if (!from || !to || from.length !== to.length) return false;
  if (from.some((el, i) => el.tagName !== to[i].tagName)) return false;

  // The cell's own drawing stays hidden under the field, as `beginEdit` leaves it.
  const shown = freshCell.querySelector<HTMLElement>('.cm-md-cell');
  if (shown) shown.hidden = true;

  from.forEach((el, i) => {
    syncAttributes(el, to[i]);
    const last = i === from.length - 1;
    const target = [...to[i].childNodes].map((node) => (node === to[i + 1] ? from[i + 1] : node));
    if (last) target.push(field);
    setChildren(el, target, last ? field : from[i + 1]);
  });
  return true;
}
