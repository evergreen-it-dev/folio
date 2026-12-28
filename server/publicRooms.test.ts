/**
 * What the live document of a published or shared table or whiteboard hands to a reader without an account. The page
 * shows such a reader the current table and a picture of the board; what its editors deleted before is not part of it.
 */
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket as WS } from 'ws';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { BinaryFileData } from '@excalidraw/excalidraw/types';
import { applyLocalElements, applyLocalFiles, boardRoots } from '../web/src/diagrams/boardYdoc.js';
import { toggleReaction } from '../web/src/diagrams/reactionsModel.js';
import { TABLE_LOCAL_ORIGIN, applyTablePatch, tableRoots } from '../web/src/tables/collab/ydoc.js';
import * as Y from 'yjs';
import * as collab from './collab.js';
import { decodeScenePayload, extractScenePayload, textEl } from './confluenceWhiteboard.js';
import { ANONYMOUS, publicReaderKit, type Person, type Room } from './publicReaderTestKit.js';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let kit: Awaited<ReturnType<typeof publicReaderKit>>;
let owner: Person;
beforeAll(async () => {
  kit = await publicReaderKit();
  owner = await kit.person('owner');
}, 60_000);
afterAll(async () => kit?.close(), 60_000);

type Reader = 'a visitor of the public site' | 'a guest of a view link';
const READERS: Reader[] = ['a visitor of the public site', 'a guest of a view link'];

/** Opens the page to `reader`; what the page payload and the live document then give them. */
async function openTo(reader: Reader, space: string, pageId: string) {
  // The control: without a published space or a link the same socket and route refuse.
  expect(await kit.join(pageId)).toBeUndefined();
  expect((await kit.call(ANONYMOUS, 'GET', `/api/public/spaces/${space}/pages/${pageId}`)).status).toBe(404);
  if (reader === 'a visitor of the public site') {
    await kit.publish(owner, space);
    return { page: (await kit.ok(ANONYMOUS, 'GET', `/api/public/spaces/${space}/pages/${pageId}`)).page, query: '', join: () => kit.join(pageId) };
  }
  const { token } = await kit.share(owner, pageId);
  return { page: (await kit.ok(ANONYMOUS, 'GET', `/api/share/${token}`)).page, query: `?share=${token}`, join: () => kit.join(pageId, { share: token }) };
}

const received = (room: Room, roots: string[], arrays: string[] = []): string =>
  JSON.stringify([...roots.map((name) => room.doc.getMap(name).toJSON()), ...arrays.map((name) => room.doc.getArray(name).toJSON())]);

describe('a deleted table column', () => {
  async function tableWithSalaries(space: string): Promise<{ id: string; column: string }> {
    const page = await kit.page(owner, space, 'Team', 'table');
    const name = await kit.ok(owner, 'POST', `/api/tables/${page.id}/columns`, { name: 'Person', type: 'text' });
    const salary = await kit.ok(owner, 'POST', `/api/tables/${page.id}/columns`, { name: 'Salary', type: 'text' });
    await kit.ok(owner, 'POST', `/api/tables/${page.id}/rows`, { rows: [{ [name.id]: 'Robin', [salary.id]: 'salary-73500' }] });
    return { id: page.id, column: salary.id };
  }

  it.each(READERS)('does not reach %s through the live document', async (reader) => {
    const space = await kit.space(owner);
    const table = await tableWithSalaries(space);
    // The owner deletes the column in the browser, before the page is opened to anybody, and closes the tab.
    const tab = (await kit.join(table.id, { person: owner }))!;
    expect(received(tab, [], ['rows'])).toContain('salary-73500');
    applyTablePatch(tab.doc, { kind: 'columns:delete', id: table.column });
    await kit.waitFor('the file without the column', async () => !(await kit.ok(owner, 'GET', `/api/pages/${table.id}`)).markdown.includes('salary-73500'));
    tab.leave();
    await kit.waitFor('the room to close', () => !collab.isLiveTable(table.id));

    const opened = await openTo(reader, space, table.id);
    expect(opened.page.markdown).toContain('Robin');
    expect(opened.page.markdown).not.toContain('salary-73500');
    const room = (await opened.join())!;
    try {
      expect(tableRoots(room.doc).columns.length).toBeGreaterThan(0);
      const rows = received(room, [], ['rows']);
      expect(rows).toContain('Robin');
      expect(rows).not.toContain('salary-73500');
    } finally {
      room.leave();
    }
  }, 60_000);

  it.each(READERS)('stays away from %s who joins while others are reading, and the table stays live', async (reader) => {
    const space = await kit.space(owner);
    const table = await tableWithSalaries(space);
    const opened = await openTo(reader, space, table.id);
    const tab = (await kit.join(table.id, { person: owner }))!;
    const first = (await opened.join())!;
    const second: Room[] = [];
    const undo = new Y.UndoManager([tableRoots(tab.doc).columns, tableRoots(tab.doc).rows, tableRoots(tab.doc).views], { trackedOrigins: new Set([null, TABLE_LOCAL_ORIGIN]) });
    try {
      expect(received(first, [], ['rows'])).toContain('salary-73500'); // published so far
      tableRoots(tab.doc).views.push([new Y.Map<unknown>(Object.entries({ id: 'paid', name: 'Paid', filter: { op: 'and', rules: [{ column: table.column, operator: 'is', value: 'filter-73500' }] } }))]);
      await kit.waitFor('the view', () => received(first, [], ['views']).includes('filter-73500'));

      undo.stopCapturing();
      applyTablePatch(tab.doc, { kind: 'columns:delete', id: table.column });
      await kit.waitFor('the column to go', () => !received(first, [], ['columns']).includes('Salary'));
      second.push((await opened.join())!);
      const all = received(second[0], ['meta'], ['rows', 'columns', 'views']);
      expect(all).toContain('Robin');
      expect(all).toContain('Paid');
      expect(all).not.toContain('salary-73500');
      expect(all).not.toContain('filter-73500');

      // The editor's room keeps the values: undo brings the column back with them, for everybody.
      undo.undo();
      await kit.waitFor('the column to come back', () => [first, second[0]].every((room) => received(room, [], ['rows']).includes('salary-73500')));
    } finally {
      for (const room of [first, ...second, tab]) room.leave();
    }
  }, 60_000);

  it('shows no row twice to a tab that comes back with the copy of an earlier visit', async () => {
    const space = await kit.space(owner);
    const table = await tableWithSalaries(space);
    await kit.publish(owner, space);
    const before = (await kit.join(table.id))!;
    before.leave();
    await kit.waitFor('the room to close', () => !collab.isLiveTable(table.id));
    const again = (await kit.join(table.id, { held: before.doc }))!;
    expect(tableRoots(again.doc).rows.length).toBe(1);
    again.leave();
  }, 60_000);

  it('gives a visitor nothing at all, not the room, when the room is gone at the last moment', async () => {
    const space = await kit.space(owner);
    const table = await tableWithSalaries(space);
    await kit.publish(owner, space);
    const tab = (await kit.join(table.id, { person: owner }))!;
    const { docs } = createRequire(import.meta.url)('y-websocket/bin/utils') as { docs: Map<string, Y.Doc> };
    const gone = vi.spyOn(docs, 'get').mockReturnValue(undefined);
    const got: unknown[] = [];
    const visitor = new WS(kit.collabUrl(table.id, '?tableOrder=rank'));
    try {
      visitor.on('message', (frame) => got.push(frame));
      const code = await new Promise((resolve) => {
        visitor.on('close', resolve);
        setTimeout(() => resolve('still open'), 3000);
      });
      expect(code).toBe(1011);
      expect(got).toEqual([]);
    } finally {
      gone.mockRestore();
      visitor.terminate();
      tab.leave();
    }
  }, 60_000);

  it('leaves nothing behind when no live document of the table was ever open, and a deleted row leaves nothing either', async () => {
    const space = await kit.space(owner);
    const closed = await tableWithSalaries(space);
    await kit.ok(owner, 'DELETE', `/api/tables/${closed.id}/columns/${closed.column}`);
    const other = await tableWithSalaries(space);
    const tab = (await kit.join(other.id, { person: owner }))!;
    applyTablePatch(tab.doc, { kind: 'rows:delete', ids: [String(tableRoots(tab.doc).rows.toArray().find((row) => JSON.stringify(row.toJSON()).includes('salary-73500'))!.get('id'))] });
    await kit.waitFor('the file without the row', async () => !(await kit.ok(owner, 'GET', `/api/pages/${other.id}`)).markdown.includes('salary-73500'));
    tab.leave();
    await kit.waitFor('the room to close', () => !collab.isLiveTable(other.id));
    await kit.publish(owner, space);
    for (const id of [closed.id, other.id]) {
      const room = (await kit.join(id))!;
      expect(received(room, [], ['rows'])).not.toContain('salary-73500');
      room.leave();
    }
  }, 60_000);
});

describe('a whiteboard', () => {
  /** A board with one text left, one text and one image deleted, and a reaction, all made as the browser makes them. */
  async function editedBoard(space: string): Promise<string> {
    const page = await kit.page(owner, space, 'Plan', 'board');
    const tab = (await kit.join(page.id, { person: owner }))!;
    const roots = boardRoots(tab.doc);
    const text = (id: string, value: string) => ({ ...textEl(() => 1, id, value, 0, 0, 200, 20, 16, '#1e1e1e'), index: 'a0', updated: Date.now() }) as unknown as ExcalidrawElement;
    const kept = text('kept', 'kept-on-the-board');
    const erased = text('erased', 'erased-from-the-board');
    const picture = { ...kept, id: 'picture', type: 'image', fileId: 'file-erased', width: 10, height: 10, index: 'a1' } as unknown as ExcalidrawElement;
    applyLocalFiles(tab.doc, roots.files, { 'file-erased': { id: 'file-erased', mimeType: 'image/png', dataURL: PNG, created: 1 } as unknown as BinaryFileData });
    applyLocalElements(tab.doc, roots.elements, [kept, erased, picture], owner.user.id);
    toggleReaction(tab.doc, roots.reactions, 'kept', '👍', owner.user.id);
    const svgOf = async (): Promise<string> => (await kit.ok(owner, 'GET', `/api/pages/${page.id}`)).svg;
    await kit.waitFor('the first save', async () => (await svgOf()).includes('erased-from-the-board'));
    const gone = (el: ExcalidrawElement) => ({ ...el, isDeleted: true, version: el.version + 1, updated: Date.now() }) as ExcalidrawElement;
    applyLocalElements(tab.doc, roots.elements, [gone(erased), gone(picture)], owner.user.id);
    await kit.waitFor('the second save', async () => !(await svgOf()).includes('erased-from-the-board'));
    tab.leave();
    await kit.waitFor('the room to close', () => !collab.isLiveBoard(page.id));
    return page.id;
  }

  it.each(READERS)('is a picture for %s: the file they get carries no deleted text, no deleted image and no account id', async (reader) => {
    const space = await kit.space(owner);
    const { page, query } = await openTo(reader, space, await editedBoard(space));
    const picture = page.svg.replace(/<metadata>[\s\S]*<\/metadata>/, '');
    expect(picture).toContain('kept-on-the-board');
    expect(picture).not.toContain('erased-from-the-board');
    expect(picture).not.toContain(PNG);
    const file = (await kit.call(ANONYMOUS, 'GET', `/files/${space}/${page.path}${query}`)).text;
    // A file without the scene is a correct answer too.
    const scene = [page.svg, file].map((svg) => extractScenePayload(svg)).map((payload) => (payload ? JSON.stringify(decodeScenePayload(payload)) : '')).join('\n');
    expect.soft(scene).not.toContain('erased-from-the-board');
    expect.soft(scene).not.toContain(PNG);
    expect.soft(scene).not.toContain(owner.user.id);
  }, 60_000);

  it.each(READERS)('gives %s no deleted text, no deleted image and no account id through the live document', async (reader) => {
    const space = await kit.space(owner);
    const opened = await openTo(reader, space, await editedBoard(space));
    const room = (await opened.join())!;
    const all = received(room, ['elements', 'files', 'reactions']);
    room.leave();
    expect(all).toContain('kept-on-the-board');
    expect(all).toContain('kept|👍|1'); // the reaction is there, its author is not
    expect.soft(all).not.toContain('erased-from-the-board');
    expect.soft(all).not.toContain(PNG);
    expect.soft(all).not.toContain(owner.user.id);
  }, 60_000);

  it('stays live for a guest of a view link, and an edit link and the members, viewers too, get the room itself', async () => {
    const space = await kit.space(owner);
    const id = await editedBoard(space);
    const [view, edit] = [await kit.share(owner, id), await kit.share(owner, id, 'edit')];
    const guest = (await kit.join(id, { share: view.token }))!;
    const editor = (await kit.join(id, { share: edit.token }))!;
    const member = await kit.person('member');
    await kit.ok(owner, 'PUT', `/api/spaces/${space}/members/${member.user.id}`, { role: 'viewer' });
    const tab = (await kit.join(id, { person: member }))!;
    try {
      for (const room of [editor, tab]) expect(received(room, ['elements'])).toContain('erased-from-the-board');
      const { elements } = boardRoots(editor.doc);
      const kept = elements.get('kept') as ExcalidrawElement;
      applyLocalElements(editor.doc, elements, [{ ...kept, id: 'note', text: 'drawn-by-the-guest', version: 1 } as unknown as ExcalidrawElement]);
      await kit.waitFor('the new text', () => received(guest, ['elements']).includes('drawn-by-the-guest'));
      applyLocalElements(editor.doc, elements, [{ ...(elements.get('note') as ExcalidrawElement), isDeleted: true, version: 2 } as ExcalidrawElement]);
      await kit.waitFor('the text to go', () => !received(guest, ['elements']).includes('drawn-by-the-guest'));
      expect(received(guest, ['elements'])).toContain('kept-on-the-board');
    } finally {
      for (const room of [guest, editor, tab]) room.leave();
    }
  }, 60_000);
});
