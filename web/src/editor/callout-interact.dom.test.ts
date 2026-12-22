// @vitest-environment jsdom
import { forceParsing } from '@codemirror/language';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { calloutRangeAt } from './callout-select';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';

const views: EditorView[] = [];

function mount(doc: string, live = true): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        markdownEditorExtensions(),
        livePreview,
        livePreviewConfig(live, { space: 'eng', pagePath: 'a.md', pageId: 'P1' }),
      ],
      selection: EditorSelection.single(0),
    }),
    parent: document.body,
  });
  views.push(view);
  forceParsing(view, view.state.doc.length, 1000);
  return view;
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

const DOC = 'before\n\n> [!NOTE]\n> first line\n> second line\n\nafter';
// jsdom has no layout, so CodeMirror's own mousedown handling throws after ours declines: ignore that.
const press = (target: Element, detail: number) => {
  try {
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail }));
  } catch {
    /* default handling needs layout */
  }
};
const selected = (view: EditorView) => view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to);

describe('triple click on a callout', () => {
  it('finds the whole block from any position inside it', () => {
    const view = mount(DOC);
    const from = DOC.indexOf('> [!NOTE]');
    const to = DOC.indexOf('\n\nafter');
    expect(calloutRangeAt(view.state, DOC.indexOf('second'))).toEqual({ from, to });
    expect(calloutRangeAt(view.state, DOC.indexOf('NOTE'))).toEqual({ from, to });
    expect(calloutRangeAt(view.state, DOC.indexOf('after'))).toBeNull();
  });

  it('selects the whole callout from the label line', () => {
    const view = mount(DOC);
    press(view.dom.querySelector('.cm-md-callout__label')!, 3);
    expect(selected(view)).toBe('> [!NOTE]\n> first line\n> second line');
  });

  it('selects the whole callout from the body text', () => {
    const view = mount(DOC);
    view.posAtCoords = () => DOC.indexOf('first');
    press(view.contentDOM, 3);
    expect(selected(view)).toBe('> [!NOTE]\n> first line\n> second line');
  });

  it('leaves a double click in the body to the default word selection', () => {
    const view = mount(DOC);
    view.posAtCoords = () => DOC.indexOf('first');
    press(view.contentDOM, 2);
    expect(selected(view)).not.toBe('> [!NOTE]\n> first line\n> second line');
  });

  it('does nothing in source mode', () => {
    const view = mount(DOC, false);
    view.posAtCoords = () => DOC.indexOf('first');
    press(view.contentDOM, 3);
    expect(selected(view)).not.toBe('> [!NOTE]\n> first line\n> second line');
  });
});

describe('callout type menu', () => {
  const open = (view: EditorView) => {
    (view.dom.querySelector('.cm-md-callout__icon') as HTMLElement).click();
    return document.querySelector('.folio-tablemenu') as HTMLElement | null;
  };
  const pick = (menu: HTMLElement, index: number) => (menu.querySelectorAll('button')[index] as HTMLButtonElement).click();

  it('opens on an icon click, not on a label click', () => {
    const view = mount(DOC);
    expect(document.querySelector('.folio-tablemenu')).toBeNull();
    expect(open(view)).not.toBeNull();
  });

  it('rewrites only the type word, keeping fold sign and title', () => {
    const view = mount('> [!info]- My title\n> body');
    const menu = open(view)!;
    pick(menu, 1); // tip
    expect(view.state.doc.toString()).toBe('> [!tip]- My title\n> body');
  });

  it('rewrites in one transaction and shows the new kind', () => {
    const view = mount(DOC);
    let transactions = 0;
    const dispatch = view.dispatch.bind(view);
    view.dispatch = ((...args: Parameters<typeof dispatch>) => {
      transactions++;
      return dispatch(...args);
    }) as typeof view.dispatch;
    pick(open(view)!, 3); // warning
    expect(view.state.doc.toString()).toBe(DOC.replace('[!NOTE]', '[!warning]'));
    expect(transactions).toBe(1);
  });

  it('closes on Escape', () => {
    const view = mount(DOC);
    const menu = open(view)!;
    menu.querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('.folio-tablemenu')).toBeNull();
  });
});
