// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { protectPageTitle } from './protected-title';
import { keepTitleSlot, placeTitleSlot, titleSlot } from './title-slot';

// jsdom has no layout: CodeMirror asks for the rectangles of a range when it measures a line.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

function host(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'folio-title-slot';
  el.textContent = 'props';
  return el;
}

function prose(html: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'folio-editor__prose';
  el.innerHTML = html;
  document.body.append(el);
  return el;
}

const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.innerHTML = '';
});

describe('placeTitleSlot (reading)', () => {
  it('goes right after the H1 the page opens with, inside its segment', () => {
    const page = prose('<div class="folio-markdown"><div class="folio-md-segment"><h1>Title</h1><p>Body</p></div></div>');
    const slot = host();
    expect(placeTitleSlot(page, slot)).toBe(true);
    expect(page.querySelector('h1')?.nextElementSibling).toBe(slot);
    expect(placeTitleSlot(page, slot)).toBe(false);
  });

  it('goes to the top of the page when it does not open with an H1, or has not rendered yet', () => {
    const page = prose('<div class="folio-markdown"><div class="folio-md-segment"><p>Body</p><h1>Late</h1></div></div>');
    const slot = host();
    placeTitleSlot(page, slot);
    expect(page.querySelector('.folio-markdown')?.firstChild).toBe(slot);

    const loading = prose('<p>Loading…</p>');
    const other = host();
    placeTitleSlot(loading, other);
    expect(loading.firstChild).toBe(other);
  });

  it('comes back under the title when the renderer replaces that part of the page', async () => {
    const page = prose('<div class="folio-markdown"><div class="folio-md-segment"><h1>Title</h1><p>Body</p></div></div>');
    const slot = host();
    const stop = keepTitleSlot(page, slot);
    page.querySelector('.folio-md-segment')!.innerHTML = '<h1>Title 2</h1><p>Body</p>';
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(page.querySelector('h1')?.nextElementSibling).toBe(slot);
    stop();
    expect(slot.isConnected).toBe(false);
  });
});

describe('titleSlot (live / source)', () => {
  function view(doc: string, slot: HTMLElement, extra: Extension[] = []): EditorView {
    const parent = document.createElement('div');
    document.body.append(parent);
    const v = new EditorView({ state: EditorState.create({ doc, extensions: [titleSlot(slot), ...extra] }), parent });
    views.push(v);
    return v;
  }

  it('draws the host as a block right after an H1 first line', () => {
    const slot = host();
    const v = view('# Title\n\nBody', slot);
    const lines = Array.from(v.contentDOM.children);
    expect(lines.indexOf(slot)).toBe(1);
    expect(lines[0].textContent).toBe('# Title');
    expect(slot.contentEditable).toBe('false');
  });

  it('takes a keystroke typed in the title with the property slot under it', async () => {
    // The slot used to sit ON the line break at the end of the H1. CodeMirror then read the browser's keystroke back
    // without that break, so the edit looked like it replaced everything to the end of the page and the H1 guard
    // dropped it: a title could not be typed into at all (owner, 13.12.2026).
    const slot = host();
    const v = view('# Title\n\nBody', slot, [protectPageTitle()]);
    v.focus();
    v.dispatch({ selection: { anchor: 4 } }); // between "Ti" and "tle"
    // Put the browser's caret where the state says it is, then let the browser do what typing does: change the DOM
    // text and report an input event.
    const walker = document.createTreeWalker(v.contentDOM.querySelector('.cm-line')!, NodeFilter.SHOW_TEXT);
    let column = 4;
    let node: Text | null = null;
    for (let next = walker.nextNode() as Text | null; next; next = walker.nextNode() as Text | null) {
      if (column <= next.length) {
        node = next;
        break;
      }
      column -= next.length;
    }
    expect(node).not.toBeNull();
    window.getSelection()!.collapse(node!, column);
    node!.insertData(column, 'X');
    v.contentDOM.dispatchEvent(new InputEvent('beforeinput', { data: 'X', inputType: 'insertText', bubbles: true, cancelable: true }));
    v.contentDOM.dispatchEvent(new InputEvent('input', { data: 'X', inputType: 'insertText', bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(v.state.doc.toString()).toBe('# TiXtle\n\nBody');
  });

  it('stays under the title when Enter is pressed at its end, and keeps the same node', () => {
    const slot = host();
    const v = view('# Title\nBody', slot);
    v.dispatch({ changes: { from: 7, insert: '\n' } });
    const lines = Array.from(v.contentDOM.children);
    expect(lines.indexOf(slot)).toBe(1);
    expect(slot.textContent).toBe('props');
  });

  it('sits at the top of a page that does not open with an H1', () => {
    const slot = host();
    const v = view('Body\n# Late', slot);
    expect(v.contentDOM.firstElementChild).toBe(slot);
  });
});

describe('typing over the whole page (Ctrl/Cmd+A) with the slot under the title', () => {
  function view(doc: string): EditorView {
    const parent = document.createElement('div');
    document.body.append(parent);
    const v = new EditorView({ state: EditorState.create({ doc, extensions: [titleSlot(host()), protectPageTitle()] }), parent });
    views.push(v);
    v.focus();
    v.dispatch({ selection: { anchor: 0, head: v.state.doc.length } });
    return v;
  }

  function typeKey(v: EditorView, data: string): InputEvent {
    const event = new InputEvent('beforeinput', { data, inputType: 'insertText', bubbles: true, cancelable: true });
    v.contentDOM.dispatchEvent(event);
    return event;
  }

  it('keeps the title and makes the key the body, on one line', () => {
    // Chrome removed such a selection across the line blocks by itself and left an empty line behind, read back as
    // the key plus a line break: Cmd+A and "Hello" gave `# New page\n\nH\nello` (Chrome check, 14.12.2026).
    const v = view('# New page\n\nBody\nMore');
    const event = typeKey(v, 'H');
    expect(event.defaultPrevented).toBe(true);
    expect(v.state.doc.toString()).toBe('# New page\n\nH');
    expect(v.state.selection.main.head).toBe(v.state.doc.length);
  });

  it('retypes the title of a page that is only its title', () => {
    const v = view('# New page');
    typeKey(v, 'H');
    expect(v.state.doc.toString()).toBe('# H');
    expect(v.state.selection.main.head).toBe(3);
  });

  it('leaves a partial selection and a composition to the browser', () => {
    const v = view('# New page\n\nBody');
    v.dispatch({ selection: { anchor: 12, head: 16 } });
    expect(typeKey(v, 'H').defaultPrevented).toBe(false);
    v.dispatch({ selection: { anchor: 0, head: v.state.doc.length } });
    const composing = new InputEvent('beforeinput', { data: 'に', inputType: 'insertCompositionText', isComposing: true, bubbles: true, cancelable: true });
    v.contentDOM.dispatchEvent(composing);
    expect(composing.defaultPrevented).toBe(false);
    expect(v.state.doc.toString()).toBe('# New page\n\nBody');
  });

  it('narrows the selection before a composition starts over the whole page', () => {
    // Left whole, CodeMirror deleted the selection when the composition started, the guard put the title back under
    // it, and the first composed character came out twice (`# New page\n\nにほんに`).
    const body = view('# New page\n\nBody');
    body.contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
    expect(body.state.doc.toString()).toBe('# New page\n\nBody');
    expect(body.state.selection.main.from).toBe(12);
    expect(body.state.selection.main.to).toBe(16);

    // A body of several lines is still a selection across lines, which CodeMirror clears itself as the composition
    // starts: only the body goes, the title stays where it is.
    const longer = view('# New page\n\nBody\nMore');
    longer.contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
    expect(longer.state.doc.toString()).toBe('# New page\n\n');
    expect(longer.state.selection.main.head).toBe(12);

    const titleOnly = view('# New page');
    titleOnly.contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
    expect(titleOnly.state.doc.toString()).toBe('# New page');
    expect(titleOnly.state.selection.main.from).toBe(2);
    expect(titleOnly.state.selection.main.to).toBe(10);
  });

  it('moves a caret in front of the marker (Source view) after it before a composition starts', () => {
    // Composed in front of `# `, the guard moved the marker back in front of the text under the composition and the
    // first character came out twice (`# ににほんTitle`).
    const v = view('# Title\n\nBody');
    v.dispatch({ selection: { anchor: 0 } });
    v.contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
    expect(v.state.selection.main.head).toBe(2);
    v.dispatch({ selection: { anchor: 5 } });
    v.contentDOM.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
    expect(v.state.selection.main.head).toBe(5);
  });
});
