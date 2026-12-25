/**
 * Showing another page's file here (docs/spec-file-owners.md §4, §7). Text alone never does it: a paste or drop of a
 * reference asks the server, which grants at once only when that lets nobody new see the file. Otherwise a panel over
 * the editor stays until a person presses the button (or the reference goes).
 */
import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, showPanel, type Panel, type ViewUpdate } from '@codemirror/view';
import { t } from './i18n';
import { pageContextFacet } from './live-preview';
import { showToast } from './toast';

const TARGET_RE = /\]\(\s*(<[^>]*>|[^()\s]*(?:\([^()]*\)[^()\s]*)*)|\b(?:src|href)\s*=\s*["']([^"']*)["']|(!?\[\[[^\]\n]+\]\])/g;
/** One paste asks about this many files at most. */
const MAX_REFERENCES = 30;
/** The panel is asked for again this long after the text stops changing. */
const SETTLE_MS = 4000;

/** The references of `text` that can mean a file of the space: no address of another site, no anchor, no note. */
export function fileReferences(text: string): string[] {
  const out = new Set<string>();
  for (const match of text.matchAll(TARGET_RE)) {
    const wiki = match[3];
    const href = wiki ?? (match[1] ?? match[2] ?? '').replace(/^<|>$/g, '').trim();
    const path = (wiki ? wiki.replace(/^!?\[\[|\]\]$/g, '').split('|')[0] : href).split(/[?#]/)[0];
    if (!path || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('//')) continue;
    if (!/\.[a-z0-9]{1,8}$/i.test(path) || /\.mdx?$/i.test(path)) continue;
    out.add(href);
  }
  return [...out].slice(0, MAX_REFERENCES);
}

interface Offer {
  /** Files some readers of the page cannot see and this person may show them. */
  files: Array<{ path: string; audience: 'space' | 'page' | 'public' }>;
  git: boolean;
}

const NONE: Offer = { files: [], git: false };
const setOffer = StateEffect.define<Offer>();

const endpoint = (pageId: string) => `/api/pages/${encodeURIComponent(pageId)}/files`;

const names = (files: Offer['files']) => files.map((file) => file.path.split('/').pop()).join(', ');

/** What stands now: which file is not seen by others, and that showing it also puts it into the repository. */
export function offerText(offer: Offer): string {
  const text = t(offer.files.length > 1 ? 'fileGrant.closedMany' : 'fileGrant.closed', { name: names(offer.files) });
  // Only what an open page shows goes to the repository.
  return offer.git && offer.files.some((file) => file.audience !== 'page') ? `${text} ${t('fileGrant.stored')}` : text;
}

/** What the button does, by its widest audience. */
export function offerButton(offer: Offer): string {
  if (offer.files.some((file) => file.audience === 'public')) return t('fileGrant.showPublic');
  return t(offer.files.some((file) => file.audience === 'space') ? 'fileGrant.showSpace' : 'fileGrant.showPage');
}

async function send(pageId: string, method: 'POST' | 'DELETE', body: object): Promise<Response> {
  return fetch(endpoint(pageId), { method, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

/** A 409 is the question (`widens`), answered by the panel; anything else that is not fine is a failure. */
async function post(pageId: string, href: string, confirmWiden: boolean): Promise<void> {
  const response = await send(pageId, 'POST', { href, confirmWiden });
  if (!response.ok && response.status !== 409) throw new Error(`grant failed with ${response.status}`);
}

async function remove(pageId: string, href: string): Promise<void> {
  const response = await send(pageId, 'DELETE', { href });
  if (!response.ok) throw new Error(`revoke failed with ${response.status}`);
}

/** A signed-in writer of the page; a share guest has nothing to grant. */
function pageOf(view: EditorView): string | undefined {
  const { pageId, shareToken } = view.state.facet(pageContextFacet);
  return !pageId || shareToken || view.state.readOnly ? undefined : pageId;
}

async function refresh(view: EditorView): Promise<void> {
  const pageId = pageOf(view);
  if (!pageId) return;
  const response = await fetch(endpoint(pageId), { credentials: 'same-origin' }).catch(() => null);
  if (!response?.ok) return;
  const offer = (await response.json().catch(() => null)) as Offer | null;
  if (offer && Array.isArray(offer.files) && view.dom.isConnected) view.dispatch({ effects: setOffer.of(offer) });
}

function panel(view: EditorView): Panel {
  const dom = document.createElement('div');
  dom.className = 'folio-editor__file-grant';
  dom.setAttribute('role', 'status');
  const text = document.createElement('span');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'folio-editor__toast-action';
  const render = () => {
    const offer = view.state.field(offered);
    text.textContent = offerText(offer);
    button.textContent = offerButton(offer);
  };
  button.addEventListener('click', () => {
    const pageId = pageOf(view);
    const offer = view.state.field(offered);
    if (!pageId) return;
    const hrefs = offer.files.map((file) => `/files/${view.state.facet(pageContextFacet).space}/${encodeURI(file.path)}`);
    void Promise.all(hrefs.map((href) => post(pageId, href, true)))
      .then(async () => {
        await refresh(view);
        showToast(view, t('fileGrant.shown', { name: names(offer.files) }), {
          label: t('fileGrant.undo'),
          run: () => {
            void Promise.all(hrefs.map((href) => remove(pageId, href)))
              .then(() => refresh(view))
              .catch(() => showToast(view, t('fileGrant.failed')));
          },
        });
      })
      .catch(() => showToast(view, t('fileGrant.failed')));
  });
  dom.append(text, ' ', button);
  render();
  return { dom, top: true, update: render };
}

const offered = StateField.define<Offer>({
  create: () => NONE,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setOffer)) return effect.value;
    return value;
  },
  provide: (field) => showPanel.from(field, (offer) => (offer.files.length > 0 ? panel : null)),
});

/** The references a person pastes or drops anywhere in the editor, table cells included. */
const onPaste = ViewPlugin.fromClass(
  class {
    private timer: ReturnType<typeof setTimeout> | undefined;
    private readonly handle: (event: Event) => void;

    constructor(private readonly view: EditorView) {
      this.handle = (event) => {
        const data = (event as ClipboardEvent).clipboardData ?? (event as DragEvent).dataTransfer;
        const pageId = pageOf(view);
        if (!data || !pageId) return;
        const hrefs = fileReferences(`${data.getData('text/plain')}\n${data.getData('text/html')}`);
        if (hrefs.length === 0) return;
        // What the server grants without asking is granted now; the rest shows up in the panel.
        void Promise.all(hrefs.map((href) => post(pageId, href, false).catch(() => undefined))).then(() => refresh(view));
      };
      view.dom.addEventListener('paste', this.handle, true);
      view.dom.addEventListener('drop', this.handle, true);
      queueMicrotask(() => void refresh(view));
    }

    update(update: ViewUpdate) {
      // While the panel is up, it follows the text: a removed reference takes its offer with it.
      if (!update.docChanged || update.state.field(offered).files.length === 0) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void refresh(this.view), SETTLE_MS);
    }

    destroy() {
      clearTimeout(this.timer);
      this.view.dom.removeEventListener('paste', this.handle, true);
      this.view.dom.removeEventListener('drop', this.handle, true);
    }
  },
);

export function fileGrants(): Extension {
  return [offered, onPaste];
}
