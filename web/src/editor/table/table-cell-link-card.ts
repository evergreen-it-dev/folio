/**
 * The hover card over a link inside a table cell. In text the card is a
 * `hoverTooltip` keyed by document position; the grid is a block widget with no
 * positions inside, so here the pointer is read off the DOM (`cellLinkAt`) and
 * the very same card (`build`, link-preview.tsx) is shown as a plain tooltip
 * placed at the link's screen box.
 *
 * One set of listeners per editor, whatever the grid redraws: mouse events are
 * delegated on the editor root. The card goes on leaving the link (unless the
 * pointer is heading for the card), on any press or focus in the editor, on
 * scrolling, and when the document changes. A document change anywhere (a
 * collaborator or an agent writing, the cell's own live write, a redraw of the
 * grid) takes the card down with the old link element; the pointer has not
 * moved, so no mouse event follows to bring it back. The plugin therefore
 * looks again at the pointer's place once the grid has settled and shows the
 * card of whatever link is still under it.
 */
import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { closeHoverTooltips, EditorView, showTooltip, ViewPlugin, type Tooltip } from '@codemirror/view';
import { hoverPreviewsSupported } from '../../markdown/pagePreview';
import { cellLinkAt, type CellLink, type LinkActions, type LinkTarget } from '../link-target';

const LEAVE_MS = 300;
/** Let the grid finish redrawing after a document change before looking at what is under the pointer. */
const SETTLE_MS = 80;

// `closeHoverTooltips` is an effect value, not an effect type: it is matched by identity.
const isClose = (effect: StateEffect<unknown>) => effect === closeHoverTooltips;

const setCard = StateEffect.define<Tooltip | null>();

const cardField = StateField.define<Tooltip | null>({
  create: () => null,
  update(card, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setCard)) return effect.value;
      if (isClose(effect)) return null; // the card's own buttons, and whatever else closes text cards
    }
    return tr.docChanged ? null : card;
  },
  provide: (field) => showTooltip.from(field),
});

function cardPlugin(build: (view: EditorView, link: LinkTarget, actions?: LinkActions) => Tooltip | null, delay: number): Extension {
  return ViewPlugin.define((view) => {
    let shownKey = '';
    let cardDom: HTMLElement | null = null;
    let openTimer = 0;
    let leaveTimer = 0;
    let settleTimer = 0;
    let shown: CellLink | null = null;
    let pointer = { x: -1, y: -1 };

    const reset = () => {
      window.clearTimeout(openTimer);
      window.clearTimeout(leaveTimer);
      openTimer = leaveTimer = 0;
      window.removeEventListener('scroll', onScroll, true);
      cardDom = null;
      shown = null;
    };
    // A press, a focus or typing is the user's own word that the card should go: nothing is brought back after it.
    const dismiss = () => {
      window.clearTimeout(settleTimer);
      settleTimer = 0;
      hide();
    };
    const hide = () => {
      const wasShown = shownKey !== '';
      reset();
      shownKey = '';
      if (wasShown) view.dispatch({ effects: setCard.of(null) });
    };
    const onScroll = (event: Event) => {
      if (!(cardDom && event.target instanceof Node && cardDom.contains(event.target))) hide();
    };
    const within = (box: DOMRect | undefined) =>
      !!box && pointer.x >= box.left && pointer.x <= box.right && pointer.y >= box.top && pointer.y <= box.bottom;
    /**
     * A card that loads grows and moves over a still pointer, and the browser
     * then reports leave events without any movement: only the pointer's real
     * place counts, over the link or over the card.
     */
    const leaveIfAway = () => {
      leaveTimer = 0;
      if (within(shown?.rect()) || within(cardDom?.getBoundingClientRect())) return;
      hide();
    };
    const track = (event: MouseEvent) => {
      pointer = { x: event.clientX, y: event.clientY };
    };
    const leaveSoon = () => {
      if (shownKey && !leaveTimer) leaveTimer = window.setTimeout(leaveIfAway, LEAVE_MS);
    };
    const show = (hit: CellLink, key: string, anchor: Element) => {
      let card: Tooltip | null = null;
      try {
        card = anchor.isConnected ? build(view, hit.link, hit.actions) : null;
      } catch {
        return; // a preview is never worth breaking the editor over
      }
      if (!card) return;
      const pos = view.posAtDOM(anchor);
      shownKey = key;
      shown = hit;
      window.addEventListener('scroll', onScroll, true);
      const tooltip: Tooltip = {
        ...card,
        pos,
        end: pos,
        create(v) {
          const made = card.create(v);
          cardDom = made.dom;
          // The pointer may cross the gap to the card and rest on it.
          made.dom.addEventListener('mouseenter', () => {
            window.clearTimeout(leaveTimer);
            leaveTimer = 0;
          });
          made.dom.addEventListener('mousemove', track);
          made.dom.addEventListener('mouseleave', (event) => {
            track(event);
            leaveSoon();
          });
          return { ...made, getCoords: hit.rect };
        },
      };
      view.dispatch({ effects: setCard.of(tooltip) });
    };

    /** The link under the pointer at (x, y), and the card for it: now, or after the hover delay. */
    const probe = (target: Element | null, x: number, y: number, wait: number) => {
      const hit = hoverPreviewsSupported() ? cellLinkAt(view, target, x, y) : null;
      if (!hit || !target) {
        window.clearTimeout(openTimer);
        openTimer = 0;
        leaveSoon();
        return;
      }
      const box = hit.rect();
      const key = `${hit.link.kind}|${JSON.stringify(hit.link)}|${Math.round(box.left)}|${Math.round(box.top)}`;
      window.clearTimeout(leaveTimer);
      leaveTimer = 0;
      if (key === shownKey) return;
      window.clearTimeout(openTimer);
      const open = () => {
        openTimer = 0;
        hide();
        show(hit, key, target);
      };
      if (wait > 0) openTimer = window.setTimeout(open, wait);
      else open();
    };
    const move = (event: MouseEvent) => {
      window.clearTimeout(settleTimer);
      settleTimer = 0;
      track(event);
      probe(event.target as Element | null, event.clientX, event.clientY, delay);
    };
    /** After a document change: what is under the still pointer now? */
    const lookAgain = (cardWasUp: boolean) => {
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        settleTimer = 0;
        if (pointer.x < 0 || shownKey) return;
        probe(document.elementFromPoint?.(pointer.x, pointer.y) ?? null, pointer.x, pointer.y, cardWasUp ? 0 : delay);
      }, SETTLE_MS);
    };
    const away = (event: MouseEvent) => {
      window.clearTimeout(settleTimer);
      settleTimer = 0;
      track(event);
      window.clearTimeout(openTimer);
      leaveSoon();
    };
    const root = view.contentDOM;
    root.addEventListener('mousemove', move);
    root.addEventListener('mouseleave', away);
    root.addEventListener('mousedown', dismiss, true);
    root.addEventListener('focusin', dismiss);
    // Typing in an open cell changes the field, not the document, until it is committed.
    root.addEventListener('input', dismiss, true);
    return {
      // The field drops the card on an edit or on `closeHoverTooltips`; this keeps the plugin in step.
      update(update) {
        const closed = update.transactions.some((tr) => tr.effects.some((e) => isClose(e)));
        if (!update.docChanged && !closed) return;
        const pending = openTimer !== 0;
        const cardWasUp = shownKey !== '';
        reset();
        shownKey = '';
        // The close effect that follows an edit is not a reason of its own to look again.
        if (update.docChanged && (cardWasUp || pending)) lookAgain(cardWasUp);
      },
      destroy() {
        window.clearTimeout(settleTimer);
        reset();
        root.removeEventListener('mousemove', move);
        root.removeEventListener('mouseleave', away);
        root.removeEventListener('mousedown', dismiss, true);
        root.removeEventListener('focusin', dismiss);
        root.removeEventListener('input', dismiss, true);
      },
    };
  });
}

export function tableCellCards(build: (view: EditorView, link: LinkTarget, actions?: LinkActions) => Tooltip | null, delay: number): Extension {
  return [cardField, cardPlugin(build, delay)];
}
