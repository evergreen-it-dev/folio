/**
 * Live-mode widget for the `::pagetree{depth=N}` directive: renders the current
 * page's child-page tree in place of the directive source.
 *
 * The tree itself is rendered by the shared component in `../markdown` (SHELL
 * owns it, and reading mode renders the same thing), which fetches
 * `GET /api/pages/:id/subtree?depth=N` on its own. This widget only maps the
 * directive to that component and offers an inline depth control.
 */
import { PAGETREE_MIN_DEPTH, PAGETREE_MAX_DEPTH, parsePagetreeLine } from '@shared/pagetreeLine';
import { createIcon } from './icons';
import { MemoryRouter } from 'react-router';
import { EditorView, WidgetType } from '@codemirror/view';
import { revealSource } from './editor-services';
import { t } from './i18n';
import { PageTree } from './pagetree-render';
import { mountReact, unmountReact } from './react-host';

export class PagetreeWidget extends WidgetType {
  constructor(
    readonly pageId: string,
    readonly depth: number,
    readonly lang: string,
  ) {
    super();
  }

  eq(other: PagetreeWidget): boolean {
    return (
      other.pageId === this.pageId && other.depth === this.depth && other.lang === this.lang
    );
  }

  get estimatedHeight(): number {
    return 120;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-md-block cm-md-pagetree';
    wrap.contentEditable = 'false';
    const controls = document.createElement('div');
    controls.className = 'cm-md-pagetree__controls';
    const title = document.createElement('strong');
    title.append(createIcon('sitemap'), t('slash.pagetree.name'));
    controls.append(title);

    const label = document.createElement('label');
    const select = document.createElement('select');
    for (let depth = PAGETREE_MIN_DEPTH; depth <= PAGETREE_MAX_DEPTH; depth++) {
      select.add(new Option(String(depth), String(depth)));
    }
    select.value = String(this.depth);
    select.disabled = view.state.readOnly;
    select.addEventListener('change', () => {
      if (!wrap.isConnected || view.state.readOnly) return;
      const depth = Number(select.value);
      if (depth === this.depth || !select.value) return;
      // Edits above the widget may have shifted its position.
      const line = view.state.doc.lineAt(view.posAtDOM(wrap));
      const start = line.text.indexOf('::pagetree');
      if (start < 0 || !parsePagetreeLine(line.text.slice(start))) return;
      const directive = line.text.slice(start).trimEnd();
      const attr = /([{\s]depth\s*=\s*)(?:"[^"]*"|[^\s}]*)/;
      const next = attr.test(directive)
        ? directive.replace(attr, (_, prefix) => prefix + depth)
        : directive.endsWith('}')
          ? directive.slice(0, -1).trimEnd() + ' depth=' + depth + '}'
          : directive + '{depth=' + depth + '}';
      const from = line.from + start;
      view.dispatch({ changes: { from, to: from + directive.length, insert: next }, userEvent: 'input' });
      view.focus();
    });
    label.append(t('pagetree.depth'), select);
    const source = document.createElement('button');
    source.type = 'button';
    source.append(createIcon('code'), t('table.source'));
    source.addEventListener('click', () => revealSource(view, wrap));
    controls.append(label, source);
    wrap.appendChild(controls);

    const host = document.createElement('div');
    host.className = 'cm-md-pagetree__host';
    wrap.appendChild(host);
    // PageTree may use react-router hooks; this subtree lives outside the app's
    // router, so the preview needs its own router.
    mountReact(
      host,
      <MemoryRouter>
        <PageTree pageId={this.pageId} depth={this.depth} />
      </MemoryRouter>,
    );

    wrap.addEventListener('mousedown', (event) => {
      if (event.button !== 0 || (event.target as HTMLElement).closest('a, button, select, label')) return;
      event.preventDefault();
    });

    return wrap;
  }

  destroy(dom: HTMLElement): void {
    const host = dom.querySelector<HTMLElement>('.cm-md-pagetree__host');
    if (host) unmountReact(host);
  }
}
