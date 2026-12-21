// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../app/api';
import { dataSession } from './folioData';
import './i18n/register';

vi.mock('../app/api', () => ({ api: {
  getPage: vi.fn(async (id: string) => ({ id, space: 's', path: 'report.md', kind: id === 'tbl' ? 'table' : 'doc', markdown: 'old', bodyRevision: 'rev', private: 'hidden' })),
  getTable: vi.fn(async () => ({ columns: [{ id: 'c', name: 'Status' }], rows: [{ id: 'r' }] })),
  listPageComments: vi.fn(async () => ({ threads: [{ id: 't', comments: [{ body: 'Hello' }] }] })),
  setTableCell: vi.fn(), updatePage: vi.fn(), createCommentThread: vi.fn(), replyToCommentThread: vi.fn(),
} }));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });
const call = (method: string, args?: object) => ({ id: 1, method, pageId: ['table', 'setCell', 'commentCell'].includes(method) ? 'tbl' : 'p', args });

it('refreshes data with separate grants per resource and document', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  const run = dataSession(() => true);
  expect(await run(call('page'))).not.toHaveProperty('private');
  await run(call('table'));
  await run(call('table'));
  await run(call('comments'));
  expect(api.getTable).toHaveBeenCalledTimes(2);
  expect(confirm).toHaveBeenCalledTimes(3);
  confirm.mockReturnValue(false);
  await expect(dataSession(() => true)(call('table'))).rejects.toThrow();
  expect(api.getTable).toHaveBeenCalledTimes(2);
});

it('confirms each write, checks thread membership and uses the doc revision', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  const run = dataSession(() => true);
  await run(call('append', { text: 'new' }));
  expect(api.updatePage).toHaveBeenCalledWith('p', { markdown: 'old\n\nnew', baseRevision: 'rev' });
  await run(call('setCell', { row: 'r', column: 'c', value: false }));
  expect(api.setTableCell).toHaveBeenCalledWith('tbl', 'r', 'c', false);
  await run(call('commentCell', { row: 'r', column: 'c', text: 'ok' }));
  expect(api.createCommentThread).toHaveBeenCalledWith('tbl', { target: { kind: 'table_cell', rowId: 'r', columnId: 'c' }, body: 'ok' });
  await expect(run(call('reply', { thread: 'other', text: 'x' }))).rejects.toThrow();
  await run(call('reply', { thread: 't', text: 'ok' }));
  expect(api.replyToCommentThread).toHaveBeenCalledTimes(1);
  confirm.mockReturnValue(false);
  await expect(run(call('append', { text: 'no' }))).rejects.toThrow();
  expect(api.updatePage).toHaveBeenCalledTimes(1);
  expect(confirm).toHaveBeenCalledTimes(5);
});

it('rejects path segments, unknown methods and a stale frame', async () => {
  const run = dataSession(() => false);
  await expect(run({ ...call('page'), pageId: '..' })).rejects.toThrow();
  await expect(run(call('fetch'))).rejects.toThrow();
  expect(api.getPage).not.toHaveBeenCalled();
  await expect(run(call('append', { text: 'x' }))).rejects.toThrow();
  expect(api.updatePage).not.toHaveBeenCalled();
});
