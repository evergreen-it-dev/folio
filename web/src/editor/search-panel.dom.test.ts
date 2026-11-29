// @vitest-environment jsdom
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { getSearchQuery, openSearchPanel } from '@codemirror/search';
import { afterEach, describe, expect, it } from 'vitest';
import { markdownEditorExtensions } from './markdown-setup';

const views: EditorView[] = [];

function mount(doc: string): EditorView {
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [markdownEditorExtensions()], selection: EditorSelection.single(0) }),
    parent: document.body,
  });
  views.push(view);
  openSearchPanel(view);
  return view;
}

const q = (sel: string) => document.querySelector<HTMLElement>(sel)!;
const type = (input: HTMLInputElement, value: string) => {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
};
const key = (target: HTMLElement, k: string, init: KeyboardEventInit = {}) =>
  target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }));

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

describe('find and replace panel', () => {
  it('renders the Folio controls instead of the stock ones', () => {
    mount('one two one');
    expect(q('.folio-find')).toBeTruthy();
    expect(document.querySelector('.cm-search')).toBeNull();
    expect(q('.folio-find__input[main-field]')).toBeTruthy();
    expect(document.querySelectorAll('.folio-find__chip[aria-pressed]').length).toBe(3);
  });

  it('shows a match counter that follows typing and the current match', () => {
    const view = mount('one two one two one');
    const input = q('.folio-find__input[main-field]') as HTMLInputElement;
    type(input, 'one');
    expect(q('.folio-find__count').textContent).toBe('3 found');
    key(input, 'Enter');
    expect(view.state.selection.main.from).toBe(0);
    expect(q('.folio-find__count').textContent).toBe('1 / 3');
    key(input, 'Enter');
    expect(q('.folio-find__count').textContent).toBe('2 / 3');
    key(input, 'Enter', { shiftKey: true });
    expect(view.state.selection.main.from).toBe(0);
    type(input, 'zzz');
    expect(q('.folio-find__count').textContent).toBe('No results');
    expect(q('.folio-find__count').dataset.empty).toBe('true');
  });

  it('toggles match case and replaces all', () => {
    const view = mount('Cat cat CAT');
    const input = q('.folio-find__input[main-field]') as HTMLInputElement;
    type(input, 'cat');
    expect(q('.folio-find__count').textContent).toBe('3 found');
    (document.querySelector('.folio-find__chip[aria-label="Match case"]') as HTMLElement).click();
    expect(getSearchQuery(view.state).caseSensitive).toBe(true);
    expect(q('.folio-find__count').textContent).toBe('1 found');
    (document.querySelector('.folio-find__chip[aria-label="Match case"]') as HTMLElement).click();

    (document.querySelector('.folio-find__chevron') as HTMLElement).click();
    const replace = q('.folio-find__row--replace input') as HTMLInputElement;
    expect(replace.closest('.folio-find__row--replace')!.hasAttribute('hidden')).toBe(false);
    type(replace, 'dog');
    (document.querySelector('.folio-find__btn[aria-label="Replace all"]') as HTMLElement).click();
    expect(view.state.doc.toString()).toBe('dog dog dog');
  });

  it('closes on Escape', () => {
    mount('abc');
    key(q('.folio-find__input[main-field]'), 'Escape');
    expect(document.querySelector('.folio-find')).toBeNull();
  });
});
