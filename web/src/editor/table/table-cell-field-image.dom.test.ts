// @vitest-environment jsdom
/**
 * An image in an OPEN table cell is a picture, not its markdown (owner,
 * 05.12.2026: "the picture is not drawn in an open cell"). In the field it is
 * one non-editable box that stands for the whole source as ONE character; the
 * maps between the field's DOM and the cell's markdown count it that way, and
 * reading the cell back gives the markdown exactly as it was.
 */
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { displayToRawOffset, imageInGrid } from './model/gfm-table';
import { createCellInput, CELL_VALUE_CHANGED } from './ui/cell-field';
import { livePreview, livePreviewConfig } from '../live-preview';
import { markdownEditorExtensions } from '../markdown-setup';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const IMG = '![OrcHub](/a/ac45/OrcHub.svg)';
const resolve = (src: string) => `resolved:${src}`;
const views: EditorView[] = [];

afterEach(() => {
  localStorage.clear();
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

function mountField(raw: string): HTMLTextAreaElement {
  const field = createCellInput(raw, 0, 0, resolve);
  document.body.appendChild(field);
  field.focus();
  return field;
}

const boxes = (field: HTMLElement) => Array.from(field.querySelectorAll<HTMLImageElement>('img.cm-md-cell-imgbox'));
const textOf = (field: HTMLElement, line = 0) => field.querySelectorAll<HTMLElement>('.cm-md-cell-text')[line];
/** What the browser does after a keystroke: the DOM changed, then `input`. */
const input = (field: HTMLElement) => field.dispatchEvent(new InputEvent('input', { bubbles: true }));

describe('an image in the open field', () => {
  it('is a picture with the resolved src, not its markdown', () => {
    const field = mountField(`${IMG}`);
    const [box] = boxes(field);
    expect(box.tagName).toBe('IMG');
    expect(box.getAttribute('src')).toBe('resolved:/a/ac45/OrcHub.svg');
    expect(box.alt).toBe('OrcHub');
    expect(field.textContent).not.toContain('![');
    expect(field.value).toBe(IMG);
  });

  it('keeps the width of a sized <img>', () => {
    const sized = '<img src="pic.png" alt="Pic" width="120">';
    const field = mountField(`a ${sized} b`);
    expect(boxes(field)[0].style.width).toBe('120px');
    expect(field.value).toBe(`a ${sized} b`);
  });

  it('draws an upload in progress as a placeholder box, and reads it back whole', () => {
    const field = mountField('![Uploading shot.png…]()');
    const [box] = boxes(field);
    expect(box.hasAttribute('src')).toBe(false);
    expect(box.classList.contains('cm-md-cell-imgpending')).toBe(true);
    expect(box.alt).toBe('Uploading shot.png…');
    expect(field.value).toBe('![Uploading shot.png…]()');
  });

  it('draws several images, one per source, and an image inside a list item', () => {
    const raw = `${IMG} and ![two](x.png) end\n• item ![three](/y.png)\n• plain`;
    const field = mountField(raw);
    expect(boxes(field).map((b) => b.dataset.imageSource)).toEqual([IMG, '![two](x.png)', '![three](/y.png)']);
    expect(field.querySelector('li .cm-md-cell-imgbox')).not.toBeNull();
    expect(field.querySelectorAll('li')).toHaveLength(2);
    expect(field.value).toBe(raw);
    input(field);
    expect(field.value).toBe(raw);
  });

  it('reads back byte for byte after any keystroke, for every image shape', () => {
    const raws = [
      IMG,
      `${IMG}${IMG}`,
      `**bold ${IMG}** tail`,
      `x ![a \\] b](u.png) y`,
      `<img src="a.png" alt="A" width="40"> ![b](c.png)`,
      `1. one ![i](j.png)\n2. two`,
      `> quote ![q](r.png)`.replace('> ', ''),
    ];
    for (const raw of raws) {
      const field = mountField(raw);
      input(field);
      expect(field.value).toBe(raw);
      field.remove();
    }
  });
});

describe('the maps between the field and its markdown', () => {
  it('a caret before and after a picture is a caret before and after its source', () => {
    const raw = `ab ${IMG} cd`;
    const field = mountField(raw);
    const after = 3 + IMG.length;
    field.setSelectionRange(3, 3);
    expect(field.selectionStart).toBe(3);
    field.setSelectionRange(after, after);
    expect(field.selectionStart).toBe(after);
    // The point is beside the picture in the text span, a picture has no inside.
    expect(document.getSelection()!.anchorNode).toBe(textOf(field));
    field.setSelectionRange(0, raw.length);
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, raw.length]);
  });

  it('a point inside the source (it cannot be reached by the caret) lands on an edge of the picture', () => {
    const field = mountField(IMG);
    field.setSelectionRange(5, 5);
    expect(field.selectionStart).toBe(IMG.length);
  });

  it('a picture at the very start and the very end of a line', () => {
    const field = mountField(`${IMG}\n${IMG}`);
    field.setSelectionRange(0, 0);
    expect(field.selectionStart).toBe(0);
    field.setSelectionRange(IMG.length, IMG.length);
    expect(field.selectionStart).toBe(IMG.length);
    const second = IMG.length + 1;
    field.setSelectionRange(second, second);
    expect(field.selectionStart).toBe(second);
    field.setSelectionRange(second + IMG.length, second + IMG.length);
    expect(field.selectionEnd).toBe(second + IMG.length);
  });

  it('a selection taken from the DOM is mapped back to source offsets', () => {
    const field = mountField(`ab ${IMG} cd`);
    const text = textOf(field);
    const selection = document.getSelection()!;
    // From the "a" through the end of the picture: text[0] "ab ", box, text[2] " cd".
    selection.setBaseAndExtent(text.firstChild!, 1, text, 2);
    expect([field.selectionStart, field.selectionEnd]).toEqual([1, 3 + IMG.length]);
  });
});

describe('editing around a picture', () => {
  it('typing before and after it changes only the typed text', () => {
    const field = mountField(`${IMG}`);
    const text = textOf(field);
    text.insertBefore(document.createTextNode('X'), text.firstChild);
    input(field);
    expect(field.value).toBe(`X${IMG}`);
    text.append(document.createTextNode('Y'));
    input(field);
    expect(field.value).toBe(`X${IMG}Y`);
  });

  it('typing in the middle of two pictures', () => {
    const field = mountField(`${IMG}![b](c.png)`);
    const [first] = boxes(field);
    first.after(document.createTextNode('-'));
    input(field);
    expect(field.value).toBe(`${IMG}-![b](c.png)`);
  });

  it('Backspace and Delete over a picture take the whole source and nothing else', () => {
    const field = mountField(`ab ${IMG} cd`);
    boxes(field)[0].remove(); // what the browser does with a picture
    input(field);
    expect(field.value).toBe('ab  cd');
    const again = mountField(`${IMG}${IMG}`);
    boxes(again)[1].remove();
    input(again);
    expect(again.value).toBe(IMG);
  });

  it('programmatic edits redraw it and keep the caret where the markdown puts it', () => {
    const field = mountField(`ab ${IMG}`);
    field.setRangeText('Z', 0, 0, 'end');
    expect(field.value).toBe(`Zab ${IMG}`);
    expect(boxes(field)).toHaveLength(1);
    expect(field.selectionStart).toBe(1);
    field.setSelectionRange(field.value.length, field.value.length);
    field.setRangeText('!', field.value.length, field.value.length, 'end');
    expect(field.value).toBe(`Zab ${IMG}!`);
    expect(field.selectionStart).toBe(field.value.length);
  });

  it('an IME composition right next to a picture leaves it alone and is read when it ends', () => {
    const field = mountField(`${IMG}`);
    const text = textOf(field);
    field.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    const composed = document.createTextNode('ni');
    text.append(composed);
    field.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    expect(boxes(field)).toHaveLength(1);
    expect(composed.isConnected).toBe(true);
    composed.textContent = '你';
    field.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    field.dispatchEvent(new Event('compositionend', { bubbles: true }));
    expect(field.value).toBe(`${IMG}你`);
  });

  it('tells its listener each time the text changed', () => {
    const field = mountField(IMG);
    let count = 0;
    field.addEventListener(CELL_VALUE_CHANGED, () => count++);
    textOf(field).append(document.createTextNode('q'));
    input(field);
    expect(count).toBe(1);
  });
});

describe('the markdown of one picture, on demand', () => {
  it('a click on a picture shows its markdown with the caret at its end; leaving puts the picture back', () => {
    const field = mountField(`a ${IMG} b`);
    boxes(field)[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(boxes(field)).toHaveLength(0);
    expect(textOf(field).textContent).toBe(`a ${IMG} b`);
    expect(field.selectionStart).toBe(2 + IMG.length);
    expect(field.value).toBe(`a ${IMG} b`);
    // Still inside the markdown: stays.
    field.setSelectionRange(5, 5);
    document.dispatchEvent(new Event('selectionchange'));
    expect(boxes(field)).toHaveLength(0);
    // Out of it: a picture again, the selection kept.
    field.setSelectionRange(0, 0);
    document.dispatchEvent(new Event('selectionchange'));
    expect(boxes(field)).toHaveLength(1);
    expect(field.selectionStart).toBe(0);
    expect(field.value).toBe(`a ${IMG} b`);
  });

  it('editing the alt in the revealed markdown works, and the result is drawn as a picture', () => {
    const field = mountField(IMG);
    boxes(field)[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    field.setRangeText('Hub', 2, 8, 'end');
    expect(field.value).toBe('![Hub](/a/ac45/OrcHub.svg)');
    field.setSelectionRange(0, 0);
    document.dispatchEvent(new Event('selectionchange'));
    expect(boxes(field)).toHaveLength(1);
    expect(boxes(field)[0].alt).toBe('Hub');
  });
});

describe('image markdown typed by hand', () => {
  /** What typing does to the DOM: the text lands in a text node, then `input`. */
  const type = (field: HTMLElement, text: string, at = 0) => {
    const span = textOf(field);
    if (!(span.firstChild instanceof Text)) span.prepend(document.createTextNode(''));
    const node = span.firstChild as Text;
    node.insertData(at, text);
    document.getSelection()!.setBaseAndExtent(node, at + text.length, node, at + text.length);
    input(field);
  };

  it('is drawn as a picture at once, and the maps count it as one character', () => {
    const field = mountField('');
    type(field, '![a](u) tail more');
    expect(boxes(field)).toHaveLength(1);
    expect(field.value).toBe('![a](u) tail more');
    // A paste over "tail" lands on "tail", not a few characters further on.
    const from = '![a](u) '.length;
    field.setSelectionRange(from, from + 4);
    field.setRangeText('PASTE', from, from + 4, 'end');
    expect(field.value).toBe('![a](u) PASTE more');
  });

  it('keeps the caret where it was typed', () => {
    const field = mountField('');
    type(field, '![a](u) tail');
    expect(field.selectionStart).toBe('![a](u) tail'.length);
    // A point inside the markdown of a picture is its far edge.
    field.setSelectionRange(2, 2);
    expect(field.selectionStart).toBe('![a](u)'.length);
  });

  it('a picture broken by typing goes back to text, and the line is read back whole', () => {
    const field = mountField('![a](u) x');
    const span = textOf(field);
    boxes(field)[0].remove();
    span.prepend(document.createTextNode('![a](u'));
    input(field);
    expect(boxes(field)).toHaveLength(0);
    expect(field.value).toBe('![a](u x');
  });

  it('a click on the second picture reveals the second one after the line was typed into', () => {
    const field = mountField('![a](u)![b](v)');
    type(field, 'abcdefg');
    expect(field.value).toBe('abcdefg![a](u)![b](v)');
    boxes(field)[1].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(boxes(field)).toHaveLength(1);
    expect(boxes(field)[0].dataset.imageSource).toBe('![a](u)');
    expect(field.selectionStart).toBe('abcdefg![a](u)![b](v)'.length);
  });

  it('a picture stripped of its data by a drag and drop is written as markdown', () => {
    const field = mountField('x');
    const img = document.createElement('img');
    img.alt = 'cat';
    img.setAttribute('src', 'resolved:/c.png');
    textOf(field).append(img);
    input(field);
    expect(field.value).toBe('x![cat](resolved:/c.png)');
  });

  it('a drag of a range with a picture is not started', () => {
    const field = mountField(`a ${IMG}`);
    document.getSelection()!.setBaseAndExtent(textOf(field).firstChild!, 0, textOf(field), 2);
    const event = new Event('dragstart', { bubbles: true, cancelable: true });
    field.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it('drops its selectionchange listener whichever way the revealed picture is cleared', () => {
    const field = mountField(`a ${IMG}`);
    const removed: string[] = [];
    const original = document.removeEventListener.bind(document);
    document.removeEventListener = ((type: string, ...rest: unknown[]) => {
      removed.push(type);
      return (original as (...args: unknown[]) => void)(type, ...rest);
    }) as typeof document.removeEventListener;
    try {
      boxes(field)[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      field.value = 'other';
      expect(removed).toContain('selectionchange');
      removed.length = 0;
      field.value = `a ${IMG}`;
      boxes(field)[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      field.setRangeText('Z', 0, 0, 'end');
      expect(removed).toContain('selectionchange');
    } finally {
      document.removeEventListener = original;
    }
  });
});

describe('copy and cut over a picture', () => {
  const clipboardEvent = (type: 'copy' | 'cut') => {
    const data = new Map<string, string>();
    const event = new Event(type, { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, 'clipboardData', { value: { setData: (k: string, v: string) => data.set(k, v) } });
    return { event, data };
  };

  it('copy puts the markdown on the clipboard', () => {
    const field = mountField(`ab ${IMG} cd`);
    field.setSelectionRange(1, 3 + IMG.length + 2);
    const { event, data } = clipboardEvent('copy');
    field.dispatchEvent(event);
    expect(data.get('text/plain')).toBe(`b ${IMG} c`);
    expect(event.defaultPrevented).toBe(true);
  });

  it('cut also removes it, as one change', () => {
    const field = mountField(`ab ${IMG} cd`);
    field.setSelectionRange(3, 3 + IMG.length);
    let count = 0;
    field.addEventListener(CELL_VALUE_CHANGED, () => count++);
    const { event, data } = clipboardEvent('cut');
    field.dispatchEvent(event);
    expect(data.get('text/plain')).toBe(IMG);
    expect(field.value).toBe('ab  cd');
    expect(count).toBe(1);
  });

  it('leaves a selection without pictures to the browser', () => {
    const field = mountField(`ab ${IMG} cd`);
    field.setSelectionRange(0, 2);
    const { event } = clipboardEvent('copy');
    field.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });
});

describe('a CLOSED cell: a click after an image', () => {
  // The grid draws an <img>, which has no text length in the DOM, while the old
  // count gave it the length of its whole source: a click on "cd" landed inside
  // the markdown, and a click after a placeholder too.
  const raw = `ab ${IMG} cd`;
  const display = 'ab '.length + ' c'.length; // the DOM text before the pointer: "ab " + " c"

  it('used to land inside the source, now lands after the same characters', () => {
    expect(displayToRawOffset(raw, display)).toBeLessThan(3 + IMG.length);
    expect(displayToRawOffset(raw, display)).toBeGreaterThan(3);
    expect(displayToRawOffset(raw, display, imageInGrid)).toBe(3 + IMG.length + 2);
  });

  it('a click at the very end of a text that ends with an image', () => {
    expect(displayToRawOffset(`ab ${IMG}`, 3, imageInGrid)).toBe(3);
    expect(displayToRawOffset(`${IMG} x`, 1, imageInGrid)).toBe(IMG.length + 1);
  });

  it('a placeholder (alt only) counts the alt it shows', () => {
    const upload = '![Up…]() z';
    expect(displayToRawOffset(upload, 4, imageInGrid)).toBe('![Up…]() '.length);
  });
});

describe('written into the document, live and not', () => {
  const DOC = ['# page', '', '| h0 | h1 |', '| --- | --- |', `| ${IMG} | b |`, '', 'tail', ''].join('\n');
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  function mount(): EditorView {
    const view = new EditorView({
      state: EditorState.create({
        doc: DOC,
        extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'docs/a.md', pageId: 'P1' })],
        selection: EditorSelection.single(0),
      }),
      parent: document.body,
    });
    views.push(view);
    return view;
  }

  it.each([
    ['live', true],
    ['not live', false],
  ])('%s: the cell opens with a picture, typing next to it writes only the text', async (_name, live) => {
    localStorage.setItem('folio:flag:tableLiveWrite', live ? '1' : '0');
    const view = mount();
    expect(view.dom.querySelectorAll('.cm-md-table-widget img.cm-md-cell-img')).toHaveLength(1);
    view.dom.querySelector('[data-row="0"][data-col="0"]')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    const field = view.dom.querySelector<HTMLTextAreaElement>('.cm-md-cellinput')!;
    expect(field.querySelectorAll('img.cm-md-cell-imgbox')).toHaveLength(1);
    expect(field.textContent).not.toContain('![');
    const text = textOf(field);
    text.insertBefore(document.createTextNode('X'), text.firstChild);
    input(field);
    text.append(document.createTextNode('Y'));
    input(field);
    await settle();
    if (live) expect(view.state.doc.toString()).toContain(`| X${IMG}Y `);
    else expect(view.state.doc.toString()).toBe(DOC);
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    await settle();
    const written = view.state.doc.toString();
    expect(written).toContain(`| X${IMG}Y `);
    expect(written.split(IMG)).toHaveLength(2);
    expect(written.replace(/ +/g, ' ').replace(/-+/g, '-')).toBe(DOC.replace(IMG, `X${IMG}Y`).replace(/ +/g, ' ').replace(/-+/g, '-'));
  });

  it('a click the browser reports at the start of the text after a picture opens the caret after the picture', () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: DOC.replace(`| ${IMG} |`, `| ${IMG} tail |`),
        extensions: [markdownEditorExtensions(), livePreview, livePreviewConfig(true, { space: 'eng', pagePath: 'docs/a.md', pageId: 'P1' })],
        selection: EditorSelection.single(0),
      }),
      parent: document.body,
    });
    views.push(view);
    const cell = view.dom.querySelector<HTMLElement>('[data-row="0"][data-col="0"]')!;
    const tail = cell.querySelector('.cm-md-cell-text')!.lastChild as Text;
    const doc = document as unknown as { caretRangeFromPoint?: () => Range };
    doc.caretRangeFromPoint = () => {
      const range = document.createRange();
      range.setStart(tail, 0);
      return range;
    };
    try {
      tail.parentElement!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
    } finally {
      delete doc.caretRangeFromPoint;
    }
    const field = view.dom.querySelector<HTMLTextAreaElement>('.cm-md-cellinput')!;
    expect(field.value).toBe(`${IMG} tail`);
    expect(field.selectionStart).toBe(IMG.length);
  });

  it('opening a cell and leaving it without a change leaves the document alone', async () => {
    const view = mount();
    view.dom.querySelector('[data-row="0"][data-col="0"]')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    const field = view.dom.querySelector<HTMLTextAreaElement>('.cm-md-cellinput')!;
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await settle();
    expect(view.state.doc.toString()).toBe(DOC);
  });
});
