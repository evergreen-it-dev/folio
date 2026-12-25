// @vitest-environment jsdom
/** The widening panel over the editor, and what an upload refused for want of a page says. */
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileGrants } from './file-grants';
import { pageContextFacet } from './live-preview';
import { insertFiles, uploadAsset } from './uploads';

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

function editor(extensions = [fileGrants()]): EditorView {
  const host = document.createElement('div');
  host.className = 'folio-editor';
  document.body.appendChild(host);
  const view = new EditorView({
    parent: host,
    state: EditorState.create({ doc: '', extensions: [pageContextFacet.of({ space: 'eng', pagePath: 'page.md', pageId: 'P1' }), ...extensions] }),
  });
  views.push(view);
  return view;
}
const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body }) as Response;

describe('the panel for files some readers of the page cannot see', () => {
  it('stands while there are any, and its button grants each of them with the confirmation', async () => {
    let waiting = [{ path: 'assets/a b.png', audience: 'space' as const }];
    const posted: unknown[] = [];
    const removed: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'DELETE') {
          removed.push(JSON.parse(String(init.body)));
          return json({ revoked: true });
        }
        if (init?.method !== 'POST') return json({ files: waiting, git: true });
        posted.push(JSON.parse(String(init.body)));
        waiting = [];
        return json({ granted: true });
      }),
    );
    const view = editor();
    const panel = await vi.waitFor(() => {
      const found = view.dom.querySelector('.folio-editor__file-grant');
      if (!found) throw new Error('no panel yet');
      return found;
    });
    expect(panel.textContent).toContain('a b.png is from a restricted page. Others see no picture here. The file will also be stored in the repository.');
    expect(panel.querySelector('button')!.textContent).toBe('Show to everyone in this space');
    panel.querySelector('button')!.click();
    await vi.waitFor(() => expect(view.dom.querySelector('.folio-editor__file-grant')).toBeNull());
    expect(posted).toEqual([{ href: '/files/eng/assets/a%20b.png', confirmWiden: true }]);

    // A short confirmation with a way back.
    const toast = await vi.waitFor(() => {
      const found = view.dom.closest('.folio-editor')!.querySelector('.folio-editor__toast');
      if (!found) throw new Error('no toast yet');
      return found;
    });
    expect(toast.textContent).toContain('a b.png is now visible here.');
    toast.querySelector('button')!.click();
    await vi.waitFor(() => expect(removed).toEqual([{ href: '/files/eng/assets/a%20b.png' }]));
  });

  it('a paste of a file reference asks for it without confirming', async () => {
    const posted: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method !== 'POST') return json({ files: [], git: false });
        posted.push(JSON.parse(String(init.body)));
        return json({ granted: true });
      }),
    );
    const view = editor();
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { getData: (type: string) => (type === 'text/plain' ? '![x](../assets/x.png) ![[y.png]]' : '') } });
    view.contentDOM.dispatchEvent(event);
    await vi.waitFor(() => expect(posted).toEqual([
      { href: '../assets/x.png', confirmWiden: false },
      { href: '![[y.png]]', confirmWiden: false },
    ]));
    expect(view.dom.querySelector('.folio-editor__file-grant')).toBeNull();
  });
});

describe('an upload the server refuses with page_required', () => {
  it('tells the writer to reload the page', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'this tab is out of date: reload the page and upload again', code: 'page_required' }, 400)));
    const view = editor([]);
    await insertFiles(view, [new File(['x'], 'a.png', { type: 'image/png' })], 0, uploadAsset);
    expect(view.dom.closest('.folio-editor')!.textContent).toContain('reload the page');
    expect(view.state.doc.toString()).not.toContain('a.png');
  });
});
