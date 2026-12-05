// @vitest-environment jsdom
/**
 * The status badge of an open table cell opens the page text's status popover (text and colour) and writes the
 * tag back over its range in the cell. Live-write on and off.
 */
import { history } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cellHeld } from '../cell-hold';
import { livePreview, livePreviewConfig } from '../live-preview';
import { markdownEditorExtensions } from '../markdown-setup';

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const CTX = { space: 'eng', pagePath: 'a/b.md', pageId: 'P1' };
const DOC = ['# T', '', '| a | b |', '| --- | --- |', '| Level :status[Open]{color=green} end | :status[A]{color=red} :status[B]{color=blue} |', ''].join('\n');
const views: EditorView[] = [];

function mount(): EditorView {
  const view = new EditorView({
    state: EditorState.create({ doc: DOC, extensions: [history(), markdownEditorExtensions(), livePreview, livePreviewConfig(true, CTX)] }),
    parent: document.body,
  });
  views.push(view);
  return view;
}
const popover = () => document.querySelector('.folio-status-pop');
const input = () => document.querySelector<HTMLInputElement>('.folio-status-pop__input')!;
const swatch = (color: string) => document.querySelector<HTMLButtonElement>(`.folio-swatch[data-use="status"][data-color="${color}"]`)!;
const type = (value: string) => {
  input().value = value;
  input().dispatchEvent(new Event('input', { bubbles: true }));
};
const key = (k: string) => input().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
const text = (v: EditorView) => v.state.doc.toString();

function openCell(col: number): HTMLTextAreaElement {
  document.querySelector(`[data-row="0"][data-col="${col}"]`)!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
  return document.querySelector<HTMLTextAreaElement>('.cm-md-cellinput')!;
}
const clickBadge = (field: HTMLElement, i = 0) =>
  field.querySelectorAll<HTMLElement>('.folio-status')[i].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  document.body.innerHTML = '';
});

describe.each([['on', '1'], ['off', '0']])('with live-write %s', (_name, flag) => {
  beforeEach(() => localStorage.setItem('folio:flag:tableLiveWrite', flag));

  it('a click on the badge opens the popover on that tag; text and colour write into the cell', () => {
    const view = mount();
    const field = openCell(0);
    clickBadge(field);
    expect(popover()).not.toBeNull();
    expect(input().value).toBe('Open');
    expect(cellHeld(field)).toBe(true);
    field.dispatchEvent(new FocusEvent('blur')); // the cell stays open under the popover
    expect(document.querySelector('.cm-md-cellinput')).toBe(field);
    type('Done');
    expect(field.value).toBe('Level :status[Done]{color=green} end');
    swatch('red').click();
    expect(field.value).toBe('Level :status[Done]{color=red} end');
    key('Enter');
    expect(popover()).toBeNull();
    expect(cellHeld(field)).toBe(false);
    expect(document.activeElement).toBe(field);
    field.dispatchEvent(new FocusEvent('blur'));
    expect(text(view)).toContain('| Level :status[Done]{color=red} end |');
  });

  it('the second of two badges in a cell is the one that changes; Escape keeps what was written', () => {
    const view = mount();
    const field = openCell(1);
    clickBadge(field, 1);
    expect(input().value).toBe('B');
    type('Bee');
    key('Escape');
    expect(field.value).toBe(':status[A]{color=red} :status[Bee]{color=blue}');
    expect(document.activeElement).toBe(field);
    field.dispatchEvent(new FocusEvent('blur'));
    expect(text(view)).toContain(':status[A]{color=red} :status[Bee]{color=blue}');
  });

  it('emptying the text and closing takes the tag out', () => {
    const view = mount();
    const field = openCell(0);
    clickBadge(field);
    type('');
    key('Enter');
    expect(field.value).toBe('Level  end');
    field.dispatchEvent(new FocusEvent('blur'));
    expect(text(view)).not.toContain(':status[Open]');
  });

  it('a press outside closes it without taking the focus back', () => {
    mount();
    const field = openCell(0);
    clickBadge(field);
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    expect(popover()).toBeNull();
    expect(cellHeld(field)).toBe(false);
  });
});
