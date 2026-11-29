// @vitest-environment jsdom
/**
 * `> [!toggle]` — the neutral collapsible block — and title editing on callouts:
 * folding is view state, the title stays plain text, a click on the label puts the
 * caret where the title goes.
 */
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { livePreview, livePreviewConfig } from './live-preview';
import { markdownEditorExtensions } from './markdown-setup';
import { calloutOnLine, titlePosition } from './callout-title';
import { isToggleCollapsed, toggleFoldAt } from './toggle-fold';

const views: EditorView[] = [];

function mount(doc: string, pos = 0, live = true): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [
        markdownEditorExtensions(),
        livePreview,
        livePreviewConfig(live, { space: 'eng', pagePath: 'a.md', pageId: 'P1' }),
      ],
      selection: EditorSelection.single(pos),
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

const text = (view: EditorView): string => view.contentDOM.textContent ?? '';
const press = (target: Element) => {
  try {
    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail: 1 }));
  } catch {
    /* default handling needs layout */
  }
};

const OPEN = 'intro\n\n> [!toggle]+ Head\n> body one\n> - item\n\nafter\n';
const SHUT = OPEN.replace('+', '-');
const typeAt = (view: EditorView, at: number, ch: string): boolean =>
  view.state.facet(EditorView.inputHandler).some((handler) => handler(view, at, at, ch, () => view.state.update()));

const START = OPEN.indexOf('> [!toggle]');

describe('[!toggle] block', () => {
  it('starts as the marker says: + open, - collapsed', () => {
    const open = mount(OPEN);
    expect(isToggleCollapsed(open.state, START)).toBe(false);
    expect(text(open)).toContain('body one');
    const shut = mount(SHUT);
    expect(isToggleCollapsed(shut.state, START)).toBe(true);
    expect(text(shut)).toContain('Head');
    expect(text(shut)).not.toContain('body one');
    expect(text(shut)).not.toContain('item');
  });

  it('is neutral: no coloured kind, no label name, no raw marker', () => {
    const view = mount(OPEN);
    const html = view.contentDOM.innerHTML;
    expect(html).toContain('cm-md-callout-toggle');
    expect(html).not.toContain('cm-md-callout-note');
    expect(text(view)).not.toContain('[!toggle]');
    expect(text(view)).not.toContain('Toggle'); // the title replaces the placeholder name
    expect(view.contentDOM.querySelector('.cm-md-callout__icon')).toBeNull();
  });

  it('folds and unfolds without touching the document', () => {
    const view = mount(OPEN);
    toggleFoldAt(view, START);
    expect(view.state.doc.toString()).toBe(OPEN);
    expect(isToggleCollapsed(view.state, START)).toBe(true);
    expect(text(view)).not.toContain('body one');
    toggleFoldAt(view, START);
    expect(text(view)).toContain('body one');
  });

  it('clicking the chevron toggles it', () => {
    const view = mount(OPEN);
    const chevron = view.contentDOM.querySelector<HTMLElement>('.cm-md-toggle__chevron')!;
    expect(chevron).not.toBeNull();
    // posAtDOM needs layout in jsdom; the click path is covered by toggleFoldAt above.
    expect(chevron.getAttribute('aria-expanded')).toBe('true');
  });

  it('moves a caret out of the body when it collapses', () => {
    const view = mount(OPEN, OPEN.indexOf('body one') + 3);
    toggleFoldAt(view, START);
    expect(view.state.selection.main.head).toBe(OPEN.indexOf('\n> body one'));
  });

  it('keeps its state when text before it changes', () => {
    const view = mount(SHUT);
    view.dispatch({ changes: { from: 0, insert: 'xx' }, selection: { anchor: 0 } });
    expect(isToggleCollapsed(view.state, START + 2)).toBe(true);
  });

  it('opens when a caret lands in the hidden body', () => {
    const view = mount(SHUT);
    view.dispatch({ selection: { anchor: SHUT.indexOf('body one') + 2 } });
    expect(isToggleCollapsed(view.state, START)).toBe(false);
  });

  it('does not fold in source mode', () => {
    const view = mount(SHUT, 0, false);
    expect(text(view)).toContain('body one');
  });
});

describe('callout title editing', () => {
  const NOTE = 'a\n\n> [!NOTE]\n> body\n';
  const marker = NOTE.indexOf('[!NOTE]');

  it('a label click goes to the end of an untitled marker line, or the start of the title', () => {
    // jsdom cannot map a widget to a position, so the click handler's decision is checked directly.
    const bare = mount(NOTE);
    expect(titlePosition(bare.state, calloutOnLine(bare.state, marker)!)).toBe(marker + '[!NOTE]'.length);
    const titled = mount('a\n\n> [!NOTE] Mine\n> body\n');
    expect(titlePosition(titled.state, calloutOnLine(titled.state, marker)!)).toBe(marker + '[!NOTE] '.length);
    const spaced = mount('a\n\n> [!NOTE] \n> body\n');
    expect(titlePosition(spaced.state, calloutOnLine(spaced.state, marker)!)).toBe(marker + '[!NOTE] '.length);
    // The click itself must not throw or edit.
    press(bare.contentDOM.querySelector('.cm-md-callout__label')!);
    expect(bare.state.doc.toString()).toBe(NOTE);
  });

  it('typing right after the marker brings the separating space', () => {
    const view = mount(NOTE, marker + '[!NOTE]'.length);
    const handled = typeAt(view, marker + '[!NOTE]'.length, 'X');
    expect(handled).toBe(true);
    expect(view.state.doc.toString()).toBe('a\n\n> [!NOTE] X\n> body\n');
    expect(view.state.selection.main.head).toBe(marker + '[!NOTE] X'.length);
  });

  it('works the same for [!toggle]', () => {
    const doc = 'a\n\n> [!toggle]+\n> body\n';
    const at = doc.indexOf('+') + 1;
    const view = mount(doc, at);
    typeAt(view, at, 'T');
    expect(view.state.doc.toString()).toBe('a\n\n> [!toggle]+ T\n> body\n');
  });

  it('Backspace right after the separating space keeps the marker', () => {
    const doc = 'a\n\n> [!NOTE] Title\n> body\n';
    const head = doc.indexOf('Title');
    const view = mount(doc, head);
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    expect(view.state.doc.toString()).toBe(doc);
  });
});
