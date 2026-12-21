import { useLayoutEffect, useRef, type RefObject } from 'react';
import { z } from 'zod';
import i18next from 'i18next';
import { api } from '../app/api';

const key = z.string().regex(/^[\w-]{1,200}$/);
const text = z.string().trim().min(1).max(500);
const cell = { row: key, column: key };
const value = z.union([text, z.literal(''), z.number().finite(), z.boolean(), z.array(text).max(20), z.null()]);
const request = z.object({ id: z.number().int(), pageId: key }).and(z.discriminatedUnion('method', [
  z.object({ method: z.literal('page') }),
  z.object({ method: z.literal('table') }),
  z.object({ method: z.literal('comments') }),
  z.object({ method: z.literal('append'), args: z.object({ text }) }),
  z.object({ method: z.literal('setCell'), args: z.object({ ...cell, value }) }),
  z.object({ method: z.literal('commentCell'), args: z.object({ ...cell, text }) }),
  z.object({ method: z.literal('reply'), args: z.object({ thread: key, text }) }),
]));

const label = (name: string) => i18next.t('artifact:live.' + name);
const clean = (s: string) => s.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, ' ');

// One session per port. Never cache data or authority across documents.
export function dataSession(active: () => boolean) {
  const grants = new Map<string, boolean>();
  return async (input: unknown) => {
    const req = request.parse(input);
    const { method, pageId } = req;
    const page = await api.getPage(pageId);
    if (!active() || page.id !== pageId) throw Error();
    if ((method === 'page' && page.kind !== 'doc') || (method === 'table' && page.kind !== 'table')) throw Error();
    const source = clean(page.space + '/' + page.path).slice(0, 180) + ' (' + pageId + ')';
    function approve(details: string) {
      if (!active() || !window.confirm([label(method), source, details].join('\n\n'))) throw Error();
    }
    if (method === 'page' || method === 'table' || method === 'comments') {
      const scope = method + ':' + pageId;
      if (!grants.has(scope)) grants.set(scope, window.confirm([label(method), source, label('trust')].join('\n\n')));
      if (!grants.get(scope)) throw Error();
      if (method === 'page') {
        const { id, title, kind, markdown, updatedAt } = page;
        return { id, title, kind, markdown, updatedAt };
      }
      if (method === 'comments') return api.listPageComments(pageId);
      const { columns, rows } = await api.getTable(pageId);
      return { columns, rows };
    }
    if (method === 'append') {
      if (page.kind !== 'doc' || page.markdown === undefined || !page.bodyRevision) throw Error();
      approve(clean(JSON.stringify(req.args.text)));
      await api.updatePage(pageId, { markdown: page.markdown + '\n\n' + req.args.text, baseRevision: page.bodyRevision });
    } else if (method === 'reply') {
      const { thread, text } = req.args;
      const { threads } = await api.listPageComments(pageId);
      const target = threads.find(t => t.id === thread);
      if (!target) throw Error();
      approve(thread + ' · ' + clean(target.comments[0]?.body ?? '').slice(0, 100) + '\n' + clean(JSON.stringify(text)));
      await api.replyToCommentThread(thread, text);
    } else {
      const { row, column } = req.args;
      const { rows, columns } = await api.getTable(pageId);
      const field = columns.find(c => c.id === column);
      if (!field || !rows.some(r => r.id === row)) throw Error();
      const next = JSON.stringify(method === 'setCell' ? req.args.value : req.args.text);
      if (next.length > 600) throw Error();
      approve(row + ' / ' + clean(field.name).slice(0, 80) + ' (' + column + ')\n' + clean(next));
      if (method === 'setCell') await api.setTableCell(pageId, row, column, req.args.value);
      else await api.createCommentThread(pageId, { target: { kind: 'table_cell', rowId: row, columnId: column }, body: req.args.text });
    }
    return true;
  };
}

export function useFolioData(ref: RefObject<HTMLIFrameElement | null>, frameKey: string, enabled: boolean, ask?: (message: string) => void) {
  const handler = useRef(ask);
  useLayoutEffect(() => { handler.current = ask; }, [ask]);
  useLayoutEffect(() => {
    let port: MessagePort | undefined;
    function connect(event: MessageEvent) {
      if (!ref.current || event.source !== ref.current.contentWindow || event.data?.folio !== 'artifact-data') return;
      const current = event.ports[0];
      if (!current) return;
      port?.close();
      port = current;
      const active = () => current === port && ref.current?.contentWindow === event.source;
      const run = dataSession(active);
      current.onmessage = async ({ data }) => {
        const id = data?.id;
        if (!Number.isSafeInteger(id) || !active()) return;
        try {
          if (data.method === 'ask') {
            const message = z.string().trim().min(1).max(900).parse(data.args?.message);
            if (!handler.current || clean(message.replace(/\n/g, ' ')) !== message.replace(/\n/g, ' ')) throw Error();
            if (!window.confirm(label('ask') + '\n\n' + message) || !active()) throw Error();
            handler.current(message);
            current.postMessage({ id, ok: true, result: true });
            return;
          }
          if (!enabled) throw Error();
          const result = await run(data);
          if (active()) current.postMessage({ id, ok: true, result });
        } catch {
          if (active()) current.postMessage({ id, ok: false, error: 'Folio request denied or unavailable' });
        }
      };
    }
    window.addEventListener('message', connect);
    return () => {
      window.removeEventListener('message', connect);
      port?.close();
      port = undefined;
    };
  }, [ref, frameKey, enabled]);
}
