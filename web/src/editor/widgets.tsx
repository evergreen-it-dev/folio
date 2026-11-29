/**
 * Small inline/block widgets used by live mode.
 *
 * Invariant: no widget owns state. Every interaction that changes content goes
 * through `view.dispatch` as a plain text edit, which the Yjs binding turns into
 * a CRDT update — so widgets, source mode and remote peers can never disagree.
 */
import { EditorView, WidgetType } from '@codemirror/view';
import type { CalloutFold } from '@shared/ofm/callout';
import { calloutCustomRow, calloutLookAt, setCalloutPlainType } from './callout-custom';
import { revealSource } from './editor-services';
import { t } from './i18n';
import { createIcon, type IconName } from './icons';
import { openMenu } from './popup-menu';
import { taskToggleEdit, unquoteLine, type CalloutType } from './live-decorations';
// Round 22: the callout heading is the SAME string reading mode prints, so it
// comes from the same place — markdown/alerts.ts's `calloutDisplayName`, over
// the markdown zone's `alerts.*` bundle and its own non-React `t()`. Importing
// it also registers the bundle, so this works even when a document is opened
// before anything in the reading pipeline has been imported. Read-only use of
// another zone: no second copy of the words to drift out of sync.
import { calloutDisplayName } from '../markdown/alerts';

function onReveal(dom: HTMLElement, view: EditorView): void {
  dom.addEventListener('mousedown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    revealSource(view, dom);
  });
}

export class TaskCheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }

  eq(other: TaskCheckboxWidget): boolean {
    return other.checked === this.checked;
  }

  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = this.checked;
    box.className = 'cm-md-task';
    box.setAttribute('aria-label', t(this.checked ? 'task.done' : 'task.notDone'));
    box.addEventListener('mousedown', (event) => event.preventDefault());
    box.addEventListener('click', (event) => {
      event.preventDefault();
      const line = view.state.doc.lineAt(view.posAtDOM(box));
      const edit = taskToggleEdit(line.text, line.from);
      if (edit) view.dispatch({ changes: edit });
    });
    return box;
  }
}

/** Bullet glyphs by nesting depth, the cycle reading mode draws: disc, circle, square. */
const BULLET_GLYPHS = ['\u2022', '\u25E6', '\u25AA'] as const;

/**
 * A bullet list marker (`-`, `*`, `+`) shown as a real bullet. The document text
 * is untouched — the widget only stands in for the marker, so copy, search and
 * the Yjs binding all still see markdown.
 */
export class BulletWidget extends WidgetType {
  constructor(readonly level: number) {
    super();
  }

  eq(other: BulletWidget): boolean {
    return other.level % BULLET_GLYPHS.length === this.level % BULLET_GLYPHS.length;
  }

  toDOM(): HTMLElement {
    const dom = document.createElement('span');
    const shape = this.level % BULLET_GLYPHS.length;
    dom.className = `cm-md-bullet cm-md-bullet--${shape}`;
    dom.textContent = BULLET_GLYPHS[shape];
    return dom;
  }

  // Let the editor treat a click on the glyph like a click on text, so the caret
  // lands next to it instead of the press being swallowed by the widget.
  ignoreEvent(): boolean {
    return false;
  }
}

const CALLOUT_ICONS: Record<CalloutType, IconName> = {
  note: 'info',
  tip: 'bulb',
  important: 'alert',
  warning: 'alert',
  caution: 'alert',
};

/**
 * The visible name of a callout of this type, in the interface language: the
 * translated name for a known type, the type as typed (capitalised) for any
 * other — decided by markdown/alerts.ts, which the reading view heads its
 * callouts with, so the two views cannot name one differently.
 */
export function calloutLabel(rawType: string): string {
  return calloutDisplayName(rawType);
}

/**
 * The heading row of a callout, shown in place of the literal `[!info]-`: the
 * icon of the callout's KIND (Obsidian's types are folded onto the five looks),
 * its name unless the author gave it a title — then the title, which stays
 * ordinary text after the label, is the heading — and, for a foldable callout
 * (`+` / `-`), a small chevron. Nothing here folds anything: the body of a
 * callout is always visible in the editor, the chevron only shows the state
 * the reading view starts in.
 *
 * Round 22 translated the name. Until then it was the marker keyword verbatim
 * ("note", capitalised by CSS), which is the one thing a Ukrainian
 * reader never sees anywhere else in the page; reading mode learned the same
 * words in the same round and both views read them from the same bundle so a
 * callout is named identically on either side of the mode switch.
 *
 * `lang` is not used to look the string up — i18next already knows the current
 * language — it is here so `eq()` sees a language switch and CodeMirror throws
 * the rendered label away instead of keeping the old words on screen.
 */
export class CalloutLabelWidget extends WidgetType {
  constructor(
    readonly type: CalloutType,
    readonly rawType: string,
    readonly fold: CalloutFold | null,
    readonly hasTitle: boolean,
    readonly lang: string,
    /** The custom icon from the marker's metadata (`[!note|🚀]`); it takes the SVG's place. */
    readonly emoji: string | null = null,
  ) {
    super();
  }

  eq(other: CalloutLabelWidget): boolean {
    return (
      other.emoji === this.emoji &&
      other.type === this.type &&
      other.rawType === this.rawType &&
      other.fold === this.fold &&
      other.hasTitle === this.hasTitle &&
      other.lang === this.lang
    );
  }

  toDOM(view?: EditorView): HTMLElement {
    const label = document.createElement('span');
    label.className = 'cm-md-callout__label';
    // The icon is a button of its own: a click opens the type menu. The label text keeps the plain-widget
    // behaviour (the caret lands next to it).
    const icon = document.createElement('span');
    icon.className = 'cm-md-callout__icon';
    icon.setAttribute('role', 'button');
    icon.setAttribute('aria-haspopup', 'menu');
    icon.setAttribute('aria-label', t('callout.changeType'));
    icon.title = t('callout.changeType');
    if (this.emoji) {
      icon.classList.add('cm-md-callout__emoji');
      icon.textContent = this.emoji;
    } else {
      icon.appendChild(createIcon(CALLOUT_ICONS[this.type]));
    }
    if (view) {
      icon.addEventListener('mousedown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      icon.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openCalloutTypeMenu(view, label, this.type);
      });
    }
    label.appendChild(icon);
    if (!this.hasTitle) {
      const name = document.createElement('span');
      name.textContent = calloutLabel(this.rawType);
      label.appendChild(name);
    }
    if (this.fold) {
      const chevron = document.createElement('span');
      chevron.className = 'cm-md-callout__fold';
      chevron.dataset.fold = this.fold;
      chevron.setAttribute('aria-hidden', 'true');
      label.appendChild(chevron);
    }
    return label;
  }

  /** Passive label: let CodeMirror place the caret. The icon handles its own events (type menu). */
  ignoreEvent(event: Event): boolean {
    return (event.target as HTMLElement | null)?.closest?.('.cm-md-callout__icon') != null;
  }
}

/** The type menu entries: the toolbar's four kinds plus caution. */
const CALLOUT_MENU: readonly { kind: string; icon: IconName }[] = [
  { kind: 'note', icon: 'info' },
  { kind: 'tip', icon: 'bulb' },
  { kind: 'important', icon: 'important' },
  { kind: 'warning', icon: 'alert' },
  { kind: 'caution', icon: 'alert' },
  { kind: 'toggle', icon: 'expand' },
];

/** Where the marker `[!type]` of the callout whose label widget is `anchor` starts, or -1. */
function markerStart(view: EditorView, anchor: HTMLElement): number {
  try {
    return view.posAtDOM(anchor);
  } catch {
    return -1;
  }
}

/**
 * Rewrites `[!old]` to `[!new]` for the callout whose label widget is `anchor`: the type word changes and the
 * custom emoji / colour go (a plain type is a plain look); the fold sign and the title stay.
 */
export function setCalloutType(view: EditorView, anchor: HTMLElement, kind: string): boolean {
  return setCalloutPlainType(view, markerStart(view, anchor), kind);
}

function openCalloutTypeMenu(view: EditorView, anchor: HTMLElement, current: CalloutType): void {
  if (!view.state.facet(EditorView.editable)) return;
  const rect = anchor.getBoundingClientRect();
  const markerFrom = markerStart(view, anchor);
  const look = calloutLookAt(view, markerFrom);
  openMenu({
    x: rect.left,
    y: rect.bottom + 4,
    ariaLabel: t('callout.changeType'),
    items: [
      ...CALLOUT_MENU.map(({ kind, icon }) => ({
        label: calloutLabel(kind),
        icon,
        tone: kind,
        selected: kind === current && !look.emoji && !look.color,
        onSelect: () => {
          setCalloutType(view, anchor, kind);
          view.focus();
        },
      })),
      'separator' as const,
      calloutCustomRow(view, markerFrom, { x: rect.left, y: rect.bottom + 4 }),
    ],
  });
}

let activeImageEditor: { anchor: HTMLElement; close: () => void } | null = null;

export class ImageWidget extends WidgetType {
  constructor(
    readonly alt: string,
    readonly src: string,
    readonly resolved: string,
    readonly width?: string,
  ) {
    super();
  }

  eq(other: ImageWidget): boolean {
    return other.resolved === this.resolved && other.alt === this.alt && other.width === this.width;
  }

  get estimatedHeight(): number {
    return 160;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-md-block cm-md-image';
    wrap.contentEditable = 'false';
    wrap.title = t('image.edit');

    const img = document.createElement('img');
    img.src = this.resolved;
    img.alt = this.alt;
    img.loading = 'lazy';
    if (this.width) img.style.width = this.width;
    img.addEventListener('error', () => {
      wrap.classList.add('cm-md-image--broken');
      img.replaceWith(brokenImage(this.src));
    });
    wrap.appendChild(img);

    if (this.alt.trim()) {
      const caption = document.createElement('figcaption');
      caption.className = 'cm-md-image__caption';
      caption.textContent = this.alt;
      wrap.appendChild(caption);
    }

    wrap.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
    });
    wrap.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openImageEditor(wrap, view, this.alt, this.src, this.width);
    });
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    if (activeImageEditor?.anchor === dom) activeImageEditor.close();
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function escapeMarkdownAlt(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/]/g, '\\]');
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function imageSource(alt: string, src: string, width?: string): string {
  if (!width) return `![${escapeMarkdownAlt(alt)}](${src})`;
  return `<img src="${escapeHtmlAttribute(src)}" alt="${escapeHtmlAttribute(alt)}" width="${width}">`;
}

/**
 * Removing the image at `pos`: its whole line, and where a blank line on each
 * side would then meet, one of them, so the gap closes the way it opened.
 */
export function imageDeleteEdit(doc: EditorView['state']['doc'], pos: number): { from: number; to: number } {
  const line = doc.lineAt(pos);
  const blank = (n: number) => n >= 1 && n <= doc.lines && unquoteLine(doc.line(n).text).text.trim() === '';
  if (doc.lines === 1) return { from: line.from, to: line.to };
  if (line.number === doc.lines) return { from: doc.line(line.number - 1).to, to: line.to };
  const to = blank(line.number - 1) && blank(line.number + 1) ? doc.line(line.number + 1).to + (line.number + 1 < doc.lines ? 1 : 0) : line.to + 1;
  return { from: line.from, to };
}

function openImageEditor(
  anchor: HTMLElement,
  view: EditorView,
  alt: string,
  src: string,
  width?: string,
): void {
  activeImageEditor?.close();
  const panel = document.createElement('div');
  panel.className = 'folio-image-editor';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', t('image.edit'));

  const descriptionLabel = document.createElement('label');
  descriptionLabel.textContent = t('image.description');
  const description = document.createElement('input');
  description.type = 'text';
  description.value = alt;
  description.placeholder = t('image.descriptionPlaceholder');
  descriptionLabel.appendChild(description);

  const sizeLabel = document.createElement('label');
  sizeLabel.textContent = t('image.size');
  const size = document.createElement('select');
  for (const [value, label] of [
    ['', t('image.sizeAuto')],
    ['25%', '25%'],
    ['50%', '50%'],
    ['75%', '75%'],
    ['100%', '100%'],
  ]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    option.selected = value === (width ?? '');
    size.appendChild(option);
  }
  sizeLabel.appendChild(size);

  const actions = document.createElement('div');
  actions.className = 'folio-image-editor__actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = t('image.cancel');
  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'folio-image-editor__save';
  save.textContent = t('image.save');
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'folio-image-editor__delete';
  remove.title = t('image.deleteTitle');
  remove.append(createIcon('trash'), document.createTextNode(t('image.delete')));
  actions.append(remove, cancel, save);
  panel.append(descriptionLabel, sizeLabel, actions);

  const dismiss = new AbortController();
  const close = () => {
    dismiss.abort();
    panel.remove();
    if (activeImageEditor?.close === close) activeImageEditor = null;
  };
  activeImageEditor = { anchor, close };
  cancel.addEventListener('click', close);
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') close();
  });
  remove.addEventListener('click', () => {
    try {
      const edit = imageDeleteEdit(view.state.doc, view.posAtDOM(anchor));
      view.dispatch({ changes: edit, selection: { anchor: edit.from }, userEvent: 'delete' });
      view.focus();
    } finally {
      close();
    }
  });
  save.addEventListener('click', () => {
    try {
      const line = view.state.doc.lineAt(view.posAtDOM(anchor));
      // An image in a callout body keeps its `> `.
      const lead = unquoteLine(line.text).lead;
      view.dispatch({
        changes: { from: line.from, to: line.to, insert: lead + imageSource(description.value, src, size.value || undefined) },
      });
    } finally {
      close();
    }
  });

  document.body.appendChild(panel);
  const rect = anchor.getBoundingClientRect();
  const panelRect = panel.getBoundingClientRect();
  panel.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - panelRect.width - 12))}px`;
  panel.style.top = `${Math.max(12, Math.min(rect.bottom + 8, window.innerHeight - panelRect.height - 12))}px`;

  // Close before an outside press reaches its target, without consuming the press.
  const dismissOptions = { capture: true, signal: dismiss.signal };
  document.addEventListener('pointerdown', (event) => {
    if (event.target instanceof Node && !panel.contains(event.target)) close();
  }, dismissOptions);
  // The panel is fixed to the viewport, so an ancestor's scroll can move its anchor away.
  document.addEventListener('scroll', (event) => {
    if (event.target instanceof Node && event.target.contains(anchor)) close();
  }, dismissOptions);

  description.focus({ preventScroll: true });
  description.select();
}

function brokenImage(src: string): HTMLElement {
  const note = document.createElement('span');
  note.className = 'cm-md-image__missing';
  note.textContent = t('image.notFound', { src });
  return note;
}
