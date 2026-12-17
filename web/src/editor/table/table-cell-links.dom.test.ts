// @vitest-environment jsdom
/**
 * Links inside table cells: the hover card and Cmd/Ctrl+click opening. The grid
 * is a block widget without document positions, so both read the cell's DOM.
 */
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { editorServicesFacet, type EditorServices } from '../editor-services';
import { livePreview, livePreviewConfig } from '../live-preview';
import { clearPreviewCache, clearWikilinkPreviewCache, linkPreview } from '../link-preview';
import { markdownEditorExtensions } from '../markdown-setup';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const CTX = { space: 'eng', pagePath: 'a/b.md', pageId: 'P1' };
const DOC = [
  '# Title',
  '',
  '| [Head](https://example.com/head) | B |',
  '| :--- | ---: |',
  '| see [site](https://example.com/x) | [mail](mailto:a@b.co) |',
  '| [ ] task | [titled](https://x.com/t "Title") |',
  '',
  'Text [out](https://example.net/t) end.',
  '',
].join('\n');
const views: EditorView[] = [];

function mount(): EditorView {
  const services: EditorServices = { openMermaidEditor() {}, createChildPage: async () => null, openPage: vi.fn() };
  const view = new EditorView({
    state: EditorState.create({
      doc: DOC,
      extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, CTX), linkPreview(), editorServicesFacet.of(services)],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const cellLink = (row: number, col: number) =>
  document.querySelector<HTMLElement>(`[data-row="${row}"][data-col="${col}"] .cm-md-link`)!;
const editorOpen = () => document.querySelector('.cm-md-cellinput') !== null;
const card = () => document.querySelector<HTMLElement>('.cm-folio-preview');

function press(el: Element, init: MouseEventInit = {}): MouseEvent {
  const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, ...init });
  el.dispatchEvent(event);
  return event;
}

const AWAY = { clientX: 900, clientY: 900 };

/** jsdom has no layout: say what is under the pointer. Removed again with the stubbed globals. */
function underPointer(find: () => Element): void {
  const doc = document as Document & { elementFromPoint?: unknown };
  doc.elementFromPoint = find;
}

let open: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  clearPreviewCache();
  clearWikilinkPreviewCache();
  open = vi.fn(() => null);
  vi.stubGlobal('open', open);
  window.open = open as unknown as typeof window.open;
});

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (document as { elementFromPoint?: unknown }).elementFromPoint;
  document.body.innerHTML = '';
});

describe('Cmd/Ctrl+click on a link in a table cell', () => {
  for (const [name, init] of [
    ['Cmd', { metaKey: true }],
    ['Ctrl', { ctrlKey: true }],
  ] as const) {
    it(`${name}+click opens the link and leaves the cell and the selection alone`, () => {
      const view = mount();
      const before = view.state.selection.toJSON();
      const event = press(cellLink(0, 0), init);
      expect(open).toHaveBeenCalledWith('https://example.com/x', '_blank', 'noopener,noreferrer');
      expect(event.defaultPrevented).toBe(true);
      expect(editorOpen()).toBe(false);
      expect(view.state.selection.toJSON()).toEqual(before);
    });
  }

  it('works in a header cell', () => {
    mount();
    press(cellLink(-1, 0), { metaKey: true });
    expect(open).toHaveBeenCalledWith('https://example.com/head', '_blank', 'noopener,noreferrer');
    expect(editorOpen()).toBe(false);
  });

  it('opens a mail link in the mail client', () => {
    mount();
    const location = { href: '' };
    vi.stubGlobal('location', location);
    press(cellLink(0, 1), { metaKey: true });
    expect(location.href).toBe('mailto:a@b.co');
  });

  it('swallows the Ctrl+click context menu over a cell link, so the cell menu does not open', () => {
    mount();
    const reached = vi.fn();
    document.addEventListener('contextmenu', reached);
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, ctrlKey: true });
    cellLink(0, 0).dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
    expect(reached).not.toHaveBeenCalled();
    document.removeEventListener('contextmenu', reached);
  });

  it('a plain click still opens the cell editor and does not open the link', () => {
    mount();
    press(cellLink(0, 0));
    expect(editorOpen()).toBe(true);
    expect(open).not.toHaveBeenCalled();
  });

  it('opens the link from an open cell too, and the cell stays open', () => {
    mount();
    press(cellLink(0, 0));
    expect(editorOpen()).toBe(true);
    const inEditor = document.querySelector<HTMLElement>('.cm-md-cellinput .cm-md-link')!;
    press(inEditor, { ctrlKey: true });
    expect(open).toHaveBeenCalledWith('https://example.com/x', '_blank', 'noopener,noreferrer');
    expect(editorOpen()).toBe(true);
  });

  it('leaves links outside tables to the text handler', () => {
    const view = mount();
    vi.spyOn(view, 'posAtCoords').mockReturnValue(DOC.indexOf('out]') + 1);
    const line = Array.from(view.contentDOM.querySelectorAll('.cm-line')).find((l) => l.textContent?.startsWith('Text'))!;
    const event = press(line, { metaKey: true });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('https://example.net/t', '_blank', 'noopener,noreferrer');
    expect(event.defaultPrevented).toBe(true);
  });

  it('a Cmd+click beside the link still opens the cell', () => {
    mount();
    press(document.querySelector('[data-row="0"][data-col="0"] .cm-md-cell-text')!, { metaKey: true });
    expect(open).not.toHaveBeenCalled();
    expect(editorOpen()).toBe(true);
  });

  it('does not take a Cmd+click on a task checkbox', () => {
    mount();
    const box = document.querySelector<HTMLElement>('[data-row="1"][data-col="0"] input[type="checkbox"]')!;
    const event = press(box, { metaKey: true });
    expect(open).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it('reads the address of a link that has a title', () => {
    mount();
    const event = press(cellLink(1, 1), { metaKey: true });
    expect(open).toHaveBeenCalledWith('https://x.com/t', '_blank', 'noopener,noreferrer');
    expect(event.defaultPrevented).toBe(true);
    expect(editorOpen()).toBe(false);
  });
});

describe('hover card on a link in a table cell', () => {
  const hover = async (el: Element) => {
    el.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 5, clientY: 5 }));
    await vi.advanceTimersByTimeAsync(450);
  };

  it('shows the address card with its button, and drops it when the pointer leaves', async () => {
    const view = mount();
    await hover(cellLink(0, 0));
    expect(card()?.textContent).toContain('https://example.com/x');
    expect(card()?.querySelector('button')).not.toBeNull();
    view.contentDOM.dispatchEvent(new MouseEvent('mouseleave', AWAY));
    await vi.advanceTimersByTimeAsync(350);
    expect(card()).toBeNull();
  });

  it('keeps the card while the pointer is on it', async () => {
    const view = mount();
    await hover(cellLink(0, 0));
    view.contentDOM.dispatchEvent(new MouseEvent('mouseleave', AWAY));
    card()!.dispatchEvent(new MouseEvent('mouseenter'));
    await vi.advanceTimersByTimeAsync(500);
    expect(card()).not.toBeNull();
    card()!.dispatchEvent(new MouseEvent('mouseleave', AWAY));
    await vi.advanceTimersByTimeAsync(350);
    expect(card()).toBeNull();
  });

  it('closes when the cell is pressed to open for editing', async () => {
    mount();
    await hover(cellLink(0, 0));
    expect(card()).not.toBeNull();
    press(cellLink(0, 0));
    expect(card()).toBeNull();
    expect(editorOpen()).toBe(true);
  });

  it('closes on scroll', async () => {
    mount();
    await hover(cellLink(0, 0));
    window.dispatchEvent(new Event('scroll'));
    expect(card()).toBeNull();
  });

  it('shows the card of a link that has a title', async () => {
    mount();
    await hover(cellLink(1, 1));
    expect(card()?.textContent).toContain('https://x.com/t');
  });

  it('stays while the pointer is still over the link, even after leave events', async () => {
    const view = mount();
    const link = cellLink(0, 0);
    vi.spyOn(link, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 20));
    link.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 50, clientY: 10 }));
    await vi.advanceTimersByTimeAsync(450);
    expect(card()).not.toBeNull();
    view.contentDOM.dispatchEvent(new MouseEvent('mouseleave', { clientX: 50, clientY: 10 }));
    card()!.dispatchEvent(new MouseEvent('mouseleave', { clientX: 50, clientY: 10 }));
    await vi.advanceTimersByTimeAsync(500);
    expect(card()).not.toBeNull();
    // the pointer really leaving ends it
    view.contentDOM.dispatchEvent(new MouseEvent('mouseleave', AWAY));
    await vi.advanceTimersByTimeAsync(350);
    expect(card()).toBeNull();
  });

  it('an external-address card has Open and a new-tab icon; the icon opens the address and closes the card', async () => {
    mount();
    await hover(cellLink(0, 0));
    const buttons = Array.from(card()!.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons.map((b) => b.textContent)).toEqual(['Open', '']);
    expect(buttons[1].title).toBe('Open in new tab');
    buttons[1].click();
    expect(open).toHaveBeenCalledWith('https://example.com/x', '_blank', 'noopener,noreferrer');
    expect(card()).toBeNull();
  });

  it('a mail card keeps its single button', async () => {
    mount();
    await hover(cellLink(0, 1));
    expect(card()!.querySelectorAll('button')).toHaveLength(1);
  });

  it('closes when its own button is pressed', async () => {
    mount();
    await hover(cellLink(0, 0));
    card()!.querySelector<HTMLButtonElement>('button')!.click();
    expect(open).toHaveBeenCalledWith('https://example.com/x', '_blank', 'noopener,noreferrer');
    expect(card()).toBeNull();
  });

  it('a document change before the card opens cancels the opening', async () => {
    const view = mount();
    cellLink(0, 0).dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 5, clientY: 5 }));
    await vi.advanceTimersByTimeAsync(200);
    view.dispatch({ changes: { from: DOC.length, insert: 'x' } });
    await vi.advanceTimersByTimeAsync(400);
    expect(card()).toBeNull();
  });

  it('a document change under the resting pointer brings the card back for the link still there', async () => {
    const view = mount();
    await hover(cellLink(0, 0));
    expect(card()).not.toBeNull();
    // Somebody else edits the document: the card goes with it, and no mouse event follows.
    underPointer(() => cellLink(0, 0));
    view.dispatch({ changes: { from: view.state.doc.length, insert: 'x' } });
    await vi.advanceTimersByTimeAsync(20);
    expect(card()).toBeNull();
    await vi.advanceTimersByTimeAsync(300);
    expect(card()?.textContent).toContain('example.com/x');
  });

  it('after a document change nothing comes back when the pointer is no longer over a link', async () => {
    const view = mount();
    await hover(cellLink(0, 0));
    underPointer(() => document.body);
    view.dispatch({ changes: { from: view.state.doc.length, insert: 'x' } });
    await vi.advanceTimersByTimeAsync(600);
    expect(card()).toBeNull();
  });

  it('typing in the open cell is the user closing the card: a later write does not bring it back', async () => {
    const view = mount();
    press(cellLink(0, 0));
    const field = document.querySelector<HTMLElement>('.cm-md-cellinput')!;
    await hover(cellLink(0, 1));
    expect(card()).not.toBeNull();
    underPointer(() => cellLink(0, 1));
    field.dispatchEvent(new Event('input', { bubbles: true }));
    view.dispatch({ changes: { from: view.state.doc.length, insert: 'x' } });
    await vi.advanceTimersByTimeAsync(600);
    expect(card()).toBeNull();
  });

  it('closes when text is typed in an open cell', async () => {
    mount();
    press(cellLink(0, 0));
    const field = document.querySelector<HTMLElement>('.cm-md-cellinput')!;
    await hover(cellLink(0, 1));
    expect(card()).not.toBeNull();
    field.dispatchEvent(new Event('input', { bubbles: true }));
    expect(card()).toBeNull();
  });

  it('shows no card over cell text that is not a link', async () => {
    mount();
    await hover(document.querySelector('[data-row="0"][data-col="0"] .cm-md-cell-text')!);
    expect(card()).toBeNull();
  });
});
