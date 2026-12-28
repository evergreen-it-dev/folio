/**
 * The role on a form says nothing about the table its answers go to: a table restricted to a few people below a form
 * that is open to the space is a supported setup. Whoever may edit the form but not open the table must not learn the
 * table's other columns, nor fill them, nor reach a table by copying in a form that names its path.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseFormFile, serializeFormFile } from '../../shared/forms/index.js';
import type { FormDoc, TableColumn } from '../../shared/contracts.js';
import { roleKit, type Person, type RoleKit } from '../roleTestKit.js';
import * as gitSync from '../gitSync.js';
import * as storage from '../storage.js';
import * as tables from '../tables/service.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const COLUMNS: TableColumn[] = [
  { id: 'name', name: 'Name', type: 'text' },
  { id: 'verdict', name: 'Board verdict', type: 'select', options: [{ value: 'dismiss', color: 'red' }, { value: 'promote', color: 'green' }] },
  { id: 'internal_note', name: 'Internal note', type: 'text' },
];

describe('a form whose table is closed to the person who edits the form', () => {
  let kit: RoleKit;
  let owner: Person;
  let editor: Person;
  let space: string;
  let form: string;
  let table: string;

  const raw = async (id = form) => fs.readFile((await storage.requireEntry(id)).absPath, 'utf8');
  /** The form's file with its fields replaced, as the form editor's Save sends it. */
  const save = async (fields: FormDoc['fields'], who = editor) => {
    const doc = parseFormFile(await raw()) as FormDoc;
    return kit.request(who, 'PUT', `/api/pages/${form}`, { markdown: serializeFormFile({ ...doc, fields }) });
  };
  const choices = async () => JSON.stringify(((await kit.request(editor, 'GET', `/api/pages/${form}`)).json() as { formChoices?: unknown }).formChoices ?? {});
  const reset = async () => {
    const res = await save([{ columnId: 'name', label: 'Name', required: false, kind: 'text' }], owner);
    expect(res.statusCode, res.body).toBe(200);
    // The save repairs the path too, for the tests after one that renamed the table: one out of reach would let them all pass.
    expect(await storage.getEntryIdByExactPath(space, (await storage.readFreshFormDoc(form)).table)).toBe(table);
  };

  beforeAll(async () => {
    kit = await roleKit();
    [owner, editor] = [await kit.person('Owner'), await kit.person('Editor')];
    space = await kit.space('Paired', [[owner, 'admin'], [editor, 'editor']]);
    form = ((await kit.request(owner, 'POST', '/api/pages', { space, parentPath: '', title: 'Review', kind: 'form', columns: COLUMNS })).json() as { id: string }).id;
    table = (await storage.getEntryIdByExactPath(space, (await storage.readFreshFormDoc(form)).table))!;
    await kit.restrict(owner, table);
    await reset();
  });

  afterAll(() => kit?.close());

  it('control: the editor opens the form, not the table, and may not add a column to it', async () => {
    expect((await kit.request(editor, 'GET', `/api/pages/${form}`)).statusCode).toBe(200);
    expect((await kit.request(editor, 'GET', `/api/tables/${table}`)).statusCode).toBe(404);
    expect((await kit.tool(editor, 'folio_table_schema', { id: table })).isError).toBe(true);
    const added = await kit.tool(editor, 'update_form', { id: form, fields: [{ columnId: 'name' }, { label: 'More' }] });
    expect(added.text).toContain('cannot add a column to the paired table');
  });

  it('update_form does not list the columns of the table in its refusal', async () => {
    const answer = await kit.tool(editor, 'update_form', { id: form, fields: [{ columnId: 'ghost', label: 'G' }] });
    expect(answer.isError).toBe(true);
    expect(answer.text).not.toMatch(/verdict|internal_note/);
    expect(answer.text).toContain('requires editor access to its table');
  });

  it('update_form does not bind a field to a column the form did not have, and does not answer with its name and type', async () => {
    const answer = await kit.tool(editor, 'update_form', { id: form, fields: [{ columnId: 'name' }, { columnId: 'verdict' }] });
    const typed = await kit.tool(editor, 'update_form', { id: form, fields: [{ columnId: 'verdict', type: 'number' }] });
    const seen = await choices();
    await reset();
    expect.soft(answer.text).not.toContain('Board verdict');
    expect.soft(typed.text).not.toContain('of type select');
    expect.soft(seen).not.toContain('dismiss');
  });

  it('update_form does not answer with the new address of the table after it was renamed', async () => {
    expect((await kit.request(owner, 'POST', `/api/pages/${table}/slug`, { slug: 'merger-votes' })).statusCode).toBe(200);
    // Control: the form still names the old address.
    expect((await kit.tool(editor, 'read_page', { id: form })).text).not.toContain('merger-votes');
    const answer = await kit.tool(editor, 'update_form', { id: form, submitButton: 'Send' });
    expect(answer.isError, answer.text).toBe(false);
    expect(answer.text).not.toContain('merger-votes');
    await reset();
  });

  it('saving the form in the web app does not bind such a column either', async () => {
    await save([{ columnId: 'verdict', label: 'V', required: false, kind: 'select' }]);
    const seen = await choices();
    await reset();
    expect(seen).not.toContain('dismiss');
  });

  it('nor does an answer to the rebound form fill it', async () => {
    await save([{ columnId: 'internal_note', label: 'N', required: false, kind: 'text' }]);
    await kit.request(editor, 'POST', `/api/forms/${form}/submit`, { values: { internal_note: 'PLANTED' } });
    await reset();
    expect(JSON.stringify((await tables.getTableSnapshot(table)).rows)).not.toContain('PLANTED');
  });

  it('nor one whose kind was changed so that any text passes for an option', async () => {
    await save([{ columnId: 'verdict', label: 'V', required: false, kind: 'select' }], owner);
    await save([{ columnId: 'verdict', label: 'V', required: false, kind: 'text' }]);
    await kit.request(editor, 'POST', `/api/forms/${form}/submit`, { values: { verdict: 'not-an-option' } });
    await reset();
    expect(JSON.stringify((await tables.getTableSnapshot(table)).rows)).not.toContain('not-an-option');
  });

  it('restoring a version of the form from before a field was taken out does not bind it again', async () => {
    const author = { name: 'Owner', email: 'owner@example.com' };
    await save([{ columnId: 'name', label: 'Name', required: false, kind: 'text' }, { columnId: 'verdict', label: 'V', required: false, kind: 'select' }], owner);
    await gitSync.commitNow(space, 'docs: with the verdict', author);
    const { history } = (await kit.request(editor, 'GET', `/api/pages/${form}/history`)).json() as { history: Array<{ sha: string }> };
    const sha = history[0].sha;
    await reset();
    await gitSync.commitNow(space, 'docs: without it', author);
    await kit.request(editor, 'POST', `/api/pages/${form}/restore/${sha}`);
    const seen = await choices();
    await reset();
    expect(seen).not.toContain('dismiss');
  });

  it('opening or saving the form does not write the new address of the table into the form', async () => {
    const at = async () => (await storage.readFreshFormDoc(form)).table;
    const was = await at();
    expect((await kit.request(owner, 'POST', `/api/pages/${table}/slug`, { slug: 'renamed-votes' })).statusCode).toBe(200);
    await kit.request(editor, 'GET', `/api/forms/${form}/table`);
    expect(await at()).toBe(was);
    expect((await save((await storage.readFreshFormDoc(form)).fields)).statusCode).toBe(200);
    expect(await at()).toBe(was);
    // Whoever may edit the table is told which one it is, and repairs the path with a save.
    expect((await kit.request(owner, 'GET', `/api/forms/${form}/table`)).json()).toEqual({ id: table });
    expect(await at()).toBe(was);
    expect((await save((await storage.readFreshFormDoc(form)).fields, owner)).statusCode).toBe(200);
    expect(await at()).toContain('renamed-votes');
    await reset();
  });

  it('control: the editor still changes labels, help and order of the fields the form has, and takes one out', async () => {
    const res = await save([{ columnId: 'name', label: 'Your name', required: true, kind: 'text', help: 'First and last' }]);
    expect(res.statusCode, res.body).toBe(200);
    const answer = await kit.tool(editor, 'update_form', { id: form, fields: [{ columnId: 'name', label: 'Name again' }], description: 'Hello' });
    expect(answer.isError, answer.text).toBe(false);
    expect(answer.data.form.fields).toEqual([{ columnId: 'name', label: 'Name again', help: 'First and last', required: true, kind: 'text' }]);
    expect((await save([])).statusCode).toBe(200);
    await reset();
  });

  it('update_form keeps the type a field has when the column has another one by now', async () => {
    await save([{ columnId: 'internal_note', label: 'N', required: false, kind: 'text' }], owner);
    expect((await kit.request(owner, 'PATCH', `/api/tables/${table}/columns/internal_note`, { type: 'longtext' })).statusCode).toBe(200);
    const answer = await kit.tool(editor, 'update_form', { id: form, fields: [{ columnId: 'internal_note' }] });
    expect(answer.isError, answer.text).toBe(false);
    expect(answer.data.form.fields).toMatchObject([{ columnId: 'internal_note', kind: 'text' }]);
    await reset();
  });

  it('control: whoever may edit the table binds its columns', async () => {
    const res = await save([{ columnId: 'verdict', label: 'V', required: false, kind: 'select' }], owner);
    expect(res.statusCode, res.body).toBe(200);
    expect(await choices()).toContain('dismiss');
    await reset();
    const answer = await kit.tool(owner, 'update_form', { id: form, fields: [{ columnId: 'name' }, { columnId: 'verdict' }] });
    await reset();
    expect(answer.isError, answer.text).toBe(false);
  });

  it('a form whose own table was taken away does not fill a closed table that is below it as well', async () => {
    const mine = ((await kit.request(editor, 'POST', '/api/pages', { space, parentPath: '', title: 'Two tables', kind: 'form', columns: COLUMNS })).json() as { id: string }).id;
    const own = (await storage.getEntryIdByExactPath(space, (await storage.readFreshFormDoc(mine)).table))!;
    const target = ((await kit.request(owner, 'POST', '/api/pages', { space, parentPath: 'two-tables', title: 'Votes', kind: 'table', columns: COLUMNS })).json() as { id: string }).id;
    await kit.restrict(owner, target);
    expect((await kit.request(editor, 'DELETE', `/api/pages/${own}`)).statusCode).toBe(200);
    expect((await kit.request(editor, 'GET', `/api/pages/${mine}`)).body).not.toContain('dismiss');
    await kit.request(editor, 'POST', `/api/forms/${mine}/submit`, { values: { name: 'PLANTED', verdict: 'promote' } });
    expect(JSON.stringify((await tables.getTableSnapshot(target)).rows)).not.toContain('PLANTED');
  });

  it('a closed table that was renamed goes on taking answers, and nobody gets the answers of another form', async () => {
    const submit = async (name: string) => (await kit.request(editor, 'POST', `/api/forms/${form}/submit`, { values: { name } })).statusCode;
    const old = (await storage.readFreshFormDoc(form)).table;
    expect((await kit.request(owner, 'POST', `/api/pages/${table}/slug`, { slug: 'votes-of-may' })).statusCode).toBe(200);
    // A table the editor may read, at the path the form still names.
    const [folder, file] = [path.posix.dirname(old), path.posix.basename(old, '.table.md')];
    const decoy = (await kit.request(editor, 'POST', '/api/pages', { space, parentPath: folder, title: file, kind: 'table', columns: COLUMNS })).json() as { id: string; path: string };
    expect(decoy.path).toBe(old);
    expect(await submit('After the rename')).toBe(201);
    expect(JSON.stringify((await tables.getTableSnapshot(table)).rows)).toContain('After the rename');
    expect((await tables.getTableSnapshot(decoy.id)).rows).toEqual([]);
    expect((await kit.request(editor, 'DELETE', `/api/pages/${decoy.id}`)).statusCode).toBe(200);
    await reset();
  });

  it('a form of an earlier version, which names its table by path only, fills a closed one after a save by somebody who may edit that', async () => {
    const submit = async () => (await kit.request(editor, 'POST', `/api/forms/${form}/submit`, { values: { name: 'Earlier version' } })).statusCode;
    const { absPath } = await storage.requireEntry(form);
    await fs.writeFile(absPath, (await raw()).replace(/^tableId: .*\n/m, ''));
    expect((await storage.readFreshFormDoc(form)).tableId).toBeUndefined();
    expect(await submit()).toBe(404);
    // Neither a save by the form's editor nor opening it by the table's is enough; the latter tells which table it would be.
    expect((await save((await storage.readFreshFormDoc(form)).fields)).statusCode).toBe(200);
    expect((await kit.request(owner, 'GET', `/api/forms/${form}/table`)).json()).toEqual({ id: table });
    expect(await submit()).toBe(404);
    expect((await kit.tool(owner, 'update_form', { id: form, description: 'Checked' })).isError).toBe(false);
    expect((await storage.readFreshFormDoc(form)).tableId).toBe(table);
    expect(await submit()).toBe(201);
    await reset();
  });

  it('nor does such a form fill a table in .agent', async () => {
    const hidden = (await kit.request(owner, 'POST', '/api/pages', { space, parentPath: '.agent', title: 'notes', kind: 'table', columns: COLUMNS })).json() as { id: string; path: string };
    const stray = ((await kit.request(editor, 'POST', '/api/pages', { space, parentPath: '', title: 'Stray', kind: 'form', columns: COLUMNS })).json() as { id: string }).id;
    const { absPath } = await storage.requireEntry(stray);
    await fs.writeFile(absPath, (await raw(stray)).replace(/^table: .*\ntableId: .*\n/m, `table: ${hidden.path}\n`));
    expect((await storage.readFreshFormDoc(stray)).table).toBe(hidden.path);
    await kit.request(editor, 'POST', `/api/forms/${stray}/submit`, { values: { name: 'PLANTED' } });
    expect(JSON.stringify((await tables.getTableSnapshot(hidden.id)).rows)).not.toContain('PLANTED');
  });

  it('nor is the id of a table in another space of any use', async () => {
    const other = await kit.space('Elsewhere', [[owner, 'admin']]);
    const far = ((await kit.request(owner, 'POST', '/api/pages', { space: other, parentPath: '', title: 'Far', kind: 'table', columns: COLUMNS })).json() as { id: string }).id;
    const stray = ((await kit.request(editor, 'POST', '/api/pages', { space, parentPath: '', title: 'Far', kind: 'form', columns: COLUMNS })).json() as { id: string }).id;
    const { absPath } = await storage.requireEntry(stray);
    await fs.writeFile(absPath, (await raw(stray)).replace(/^tableId: .*$/m, `tableId: ${far}`));
    expect((await storage.readFreshFormDoc(stray)).tableId).toBe(far);
    await kit.request(editor, 'POST', `/api/forms/${stray}/submit`, { values: { name: 'PLANTED' } });
    expect((await tables.getTableSnapshot(far)).rows).toEqual([]);
  });

  it('a form made for a table finds it when both have moved and the table is closed', async () => {
    const made = ((await kit.request(owner, 'POST', '/api/pages', { space, parentPath: '', title: 'Requests', kind: 'table', columns: COLUMNS })).json() as { id: string }).id;
    const its = ((await kit.request(owner, 'POST', `/api/pages/${made}/create-form`)).json() as { id: string }).id;
    expect((await kit.request(owner, 'POST', `/api/pages/${its}/move`, { toParentPath: 'front' })).statusCode).toBe(200);
    expect((await kit.request(owner, 'POST', `/api/pages/${made}/slug`, { slug: 'requests-of-may' })).statusCode).toBe(200);
    await kit.restrict(owner, made);
    expect((await kit.request(editor, 'POST', `/api/forms/${its}/submit`, { values: { name: 'Please' } })).statusCode).toBe(201);
  });

  // Whoever edits an open page moves what is below it, closed tables included, and so decides at which path one is.
  describe('a closed table brought to the path of a deleted one', () => {
    const FIELDS: FormDoc['fields'] = [
      { columnId: 'verdict', label: 'V', required: false, kind: 'select' },
      { columnId: 'internal_note', label: 'N', required: false, kind: 'text' },
    ];
    const post = async (who: Person, url: string, body?: object) => {
      const res = await kit.request(who, 'POST', url, body);
      expect(res.statusCode, `${url}: ${res.body}`).toBeLessThan(300);
      return res.json() as { id: string; path: string };
    };
    /** The editor makes `title` with a table of their own, at the path the closed one had, asks for its columns, and gives the path back. */
    const bait = async (title: string, parentPath: string, slug: string, at: string) => {
      const mine = await post(editor, '/api/pages', { space, parentPath, title, kind: 'form', columns: COLUMNS });
      const doc = await storage.readFreshFormDoc(mine.id);
      expect(doc.table).toBe(at);
      expect((await kit.request(editor, 'PUT', `/api/pages/${mine.id}`, { markdown: serializeFormFile({ ...doc, fields: FIELDS }) })).statusCode).toBe(200);
      expect((await kit.request(editor, 'DELETE', `/api/pages/${(await storage.getEntryIdByExactPath(space, at))!}`)).statusCode).toBe(200);
      // Takes the empty folder of the form along.
      await post(editor, `/api/pages/${mine.id}/slug`, { slug });
      return mine.id;
    };
    const expectOut = async (id: string, target: string) => {
      expect((await storage.readFreshFormDoc(id)).table).toBe((await storage.requireEntry(target)).relPath);
      expect.soft((await kit.request(editor, 'GET', `/api/pages/${id}`)).body).not.toContain('dismiss');
      expect.soft((await kit.request(editor, 'POST', `/api/forms/${id}/submit`, { values: { internal_note: 'PLANTED' } })).statusCode).toBe(404);
      expect(JSON.stringify((await tables.getTableSnapshot(target)).rows)).not.toContain('PLANTED');
    };

    it('by renaming its form and back', async () => {
      const victim = await post(owner, '/api/pages', { space, parentPath: '', title: 'Appraisal', kind: 'form', columns: COLUMNS });
      const at = 'appraisal/appraisal.table.md';
      const target = (await storage.getEntryIdByExactPath(space, at))!;
      await kit.restrict(owner, target);
      await post(editor, `/api/pages/${victim.id}/slug`, { slug: 'away' });
      const id = await bait('Appraisal', '', 'bait-form', at);
      await post(editor, `/api/pages/${victim.id}/slug`, { slug: 'appraisal' });
      await expectOut(id, target);
      // The form it belongs to takes answers all the same.
      expect((await kit.request(editor, 'POST', `/api/forms/${victim.id}/submit`, { values: { name: 'Honest' } })).statusCode).toBe(201);
    });

    it('by renaming an open page above it and back', async () => {
      const page = await post(owner, '/api/pages', { space, parentPath: '', title: 'Team', kind: 'doc' });
      const made = await post(owner, '/api/pages', { space, parentPath: 'team/pay', title: 'pay', kind: 'table', columns: COLUMNS });
      expect(made.path).toBe('team/pay/pay.table.md');
      await kit.restrict(owner, made.id);
      await post(editor, `/api/pages/${page.id}/slug`, { slug: 'crew' });
      const mine = await post(editor, '/api/pages', { space, parentPath: '', title: 'Team', kind: 'doc' });
      const id = await bait('Pay', 'team', 'team-bait', made.path);
      await post(editor, `/api/pages/${mine.id}/slug`, { slug: 'team-of-mine' });
      await post(editor, `/api/pages/${page.id}/slug`, { slug: 'team' });
      await expectOut(id, made.id);
    });
  });

  it.each(['PUT', 'update_form'])('a save (%s) records the table it was checked for, not one that is found after that went away', async (how) => {
    const title = `Race ${how === 'PUT' ? 'one' : 'two'}`;
    const mine = (await kit.request(editor, 'POST', '/api/pages', { space, parentPath: '', title, kind: 'form', columns: COLUMNS })).json() as { id: string; path: string };
    const before = await storage.readFreshFormDoc(mine.id);
    const target = ((await kit.request(owner, 'POST', '/api/pages', { space, parentPath: mine.path.replace('.form.md', ''), title: 'Closed votes', kind: 'table', columns: COLUMNS })).json() as { id: string }).id;
    await kit.restrict(owner, target);
    // The form's own table goes right after the form was written, before anything else.
    const write = storage.writeFormDoc;
    const spy = vi.spyOn(storage, 'writeFormDoc').mockImplementationOnce(async (...args) => {
      const meta = await write(...args);
      expect((await kit.request(editor, 'DELETE', `/api/pages/${before.tableId!}`)).statusCode).toBe(200);
      return meta;
    });
    if (how === 'PUT') await kit.request(editor, 'PUT', `/api/pages/${mine.id}`, { markdown: serializeFormFile(before) });
    else await kit.tool(editor, 'update_form', { id: mine.id, description: 'x' });
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect(await storage.getEntry(before.tableId!)).toBeUndefined();
    expect.soft((await storage.readFreshFormDoc(mine.id)).tableId).toBe(before.tableId);
    expect.soft((await kit.request(editor, 'POST', `/api/forms/${mine.id}/submit`, { values: { name: 'PLANTED' } })).statusCode).toBe(404);
    expect(JSON.stringify((await tables.getTableSnapshot(target)).rows)).not.toContain('PLANTED');
  });

  it('a table made at the path of the deleted one does not get the answers', async () => {
    const poll = ((await kit.request(owner, 'POST', '/api/pages', { space, parentPath: '', title: 'Hotline', kind: 'form', columns: COLUMNS })).json() as { id: string }).id;
    const { table: at, tableId } = await storage.readFreshFormDoc(poll);
    await kit.restrict(owner, tableId!);
    expect((await kit.request(owner, 'DELETE', `/api/pages/${tableId!}`)).statusCode).toBe(200);
    const [folder, file] = [path.posix.dirname(at), path.posix.basename(at, '.table.md')];
    const next = (await kit.request(editor, 'POST', '/api/pages', { space, parentPath: folder, title: file, kind: 'table', columns: COLUMNS })).json() as { id: string; path: string };
    expect(next.path).toBe(at);
    expect(next.id).not.toBe(tableId);
    const submit = async () => (await kit.request(owner, 'POST', `/api/forms/${poll}/submit`, { values: { name: 'In confidence' } })).statusCode;
    expect.soft(await submit()).toBe(404);
    // Opening the form does not change that, a save by somebody who may edit the new table does.
    await kit.request(editor, 'GET', `/api/forms/${poll}/table`);
    expect.soft(await submit()).toBe(404);
    expect((await tables.getTableSnapshot(next.id)).rows).toEqual([]);
    expect((await kit.tool(owner, 'update_form', { id: poll, description: 'New table' })).isError).toBe(false);
    expect((await storage.readFreshFormDoc(poll)).tableId).toBe(next.id);
    expect(await submit()).toBe(201);
  });

  it('nobody sets, changes or takes out the id of the table with a request', async () => {
    const own = ((await kit.request(editor, 'POST', '/api/pages', { space, parentPath: '', title: 'Forger', kind: 'form', columns: COLUMNS })).json() as { id: string }).id;
    const before = await storage.readFreshFormDoc(own);
    expect(before.tableId).toBe(await storage.getEntryIdByExactPath(space, before.table));
    const now = async (id: string) => (({ table: at, tableId }) => ({ table: at, tableId }))(await storage.readFreshFormDoc(id));
    const put = (id: string, doc: FormDoc) => kit.request(editor, 'PUT', `/api/pages/${id}`, { markdown: serializeFormFile(doc) });

    // Their own form is not pointed at the closed table: by the web editor, an earlier version, properties or a tool.
    const target = await storage.readFreshFormDoc(form);
    expect((await put(own, { ...before, table: target.table, tableId: table })).statusCode).toBe(200);
    expect.soft(await now(own), 'PUT').toEqual({ table: before.table, tableId: before.tableId });
    const file = (await storage.requireEntry(own)).absPath;
    const honest = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, serializeFormFile({ ...before, table: target.table, tableId: table }));
    await gitSync.commitNow(space, 'docs: a version that names the closed table', { name: 'Owner', email: 'owner@example.com' });
    const { history } = (await kit.request(editor, 'GET', `/api/pages/${own}/history`)).json() as { history: Array<{ sha: string }> };
    await fs.writeFile(file, honest);
    expect((await kit.request(editor, 'POST', `/api/pages/${own}/restore/${history[0].sha}`)).statusCode).toBe(200);
    expect.soft(await now(own), 'restore').toEqual({ table: before.table, tableId: before.tableId });
    expect.soft((await kit.request(editor, 'PUT', `/api/pages/${own}/properties`, { properties: { tableId: table } })).statusCode, 'properties').toBe(400);
    expect.soft((await kit.tool(editor, 'set_page_properties', { id: own, properties: { tableId: table }, merge: true })).isError, 'set_page_properties').toBe(true);
    await kit.tool(editor, 'update_form', { id: own, description: 'x', tableId: table, table: target.table });
    expect.soft(await now(own), 'tools').toEqual({ table: before.table, tableId: before.tableId });

    // Nor is it taken out of the form of the closed table, which would stop that.
    expect((await put(form, { ...target, tableId: undefined })).statusCode).toBe(200);
    await kit.request(editor, 'PUT', `/api/pages/${form}/properties`, { properties: {} });
    expect((await now(form)).tableId).toBe(table);
  });

  it('a form given the name of a folder does not take the closed table there when somebody who may edit that opens or copies the form', async () => {
    const target = (await kit.request(owner, 'POST', '/api/pages', { space, parentPath: 'panel', title: 'votes', kind: 'table', columns: COLUMNS })).json() as { id: string; path: string };
    await kit.restrict(owner, target.id);
    // The table is made first, so that the form is below it and has no folder of its own: nothing is in the way of the name.
    const mine = ((await kit.request(editor, 'POST', '/api/pages', { space, parentPath: '', title: 'Source', kind: 'table', columns: COLUMNS })).json() as { id: string }).id;
    const its = ((await kit.request(editor, 'POST', `/api/pages/${mine}/create-form`)).json() as { id: string }).id;
    expect((await kit.request(editor, 'POST', `/api/pages/${its}/slug`, { slug: 'panel' })).statusCode).toBe(200);
    expect((await kit.request(editor, 'POST', `/api/pages/${its}/move`, { toParentPath: '' })).statusCode).toBe(200);
    expect((await kit.request(editor, 'DELETE', `/api/pages/${mine}`)).statusCode).toBe(200);
    const planted = async (id: string) => {
      await kit.request(editor, 'POST', `/api/forms/${id}/submit`, { values: { name: 'PLANTED', verdict: 'promote' } });
      return JSON.stringify((await tables.getTableSnapshot(target.id)).rows).includes('PLANTED');
    };

    expect((await kit.request(owner, 'GET', `/api/pages/${its}`)).statusCode).toBe(200);
    await kit.request(owner, 'GET', `/api/forms/${its}/table`);
    expect.soft(await planted(its), 'opened').toBe(false);
    const copy = ((await kit.request(owner, 'POST', `/api/pages/${its}/copy`, { toSpace: space, toParentPath: '', includeChildren: false })).json() as { id: string }).id;
    expect.soft(await planted(copy), 'copied').toBe(false);
    expect((await storage.readFreshFormDoc(its)).table).not.toBe(target.path);
  });

  it('a form that lost its table does not take a closed one from a folder with the name of the form', async () => {
    const target = ((await kit.request(owner, 'POST', '/api/pages', { space, parentPath: 'people', title: 'votes', kind: 'table', columns: COLUMNS })).json() as { id: string }).id;
    await kit.restrict(owner, target);
    const mine = ((await kit.request(editor, 'POST', '/api/pages', { space, parentPath: 'stock', title: 'Bait', kind: 'table', columns: COLUMNS })).json() as { id: string }).id;
    const its = ((await kit.request(editor, 'POST', `/api/pages/${mine}/create-form`)).json() as { id: string }).id;
    await kit.request(editor, 'POST', `/api/pages/${its}/slug`, { slug: 'people' });
    await kit.request(editor, 'POST', `/api/pages/${its}/move`, { toParentPath: '' });
    await kit.request(editor, 'DELETE', `/api/pages/${mine}`);
    await kit.request(editor, 'POST', `/api/forms/${its}/submit`, { values: { name: 'PLANTED', verdict: 'promote' } });
    expect(JSON.stringify((await tables.getTableSnapshot(target)).rows)).not.toContain('PLANTED');
  });

  describe('copies of a form within the space', () => {
    it('a copy of the form alone does not fill the closed table', async () => {
      const made = await kit.request(editor, 'POST', `/api/pages/${form}/duplicate`, {});
      expect(made.statusCode, made.body).toBe(201);
      const copy = (made.json() as { id: string }).id;
      await kit.request(editor, 'POST', `/api/forms/${copy}/submit`, { values: { name: 'PLANTED-BY-COPY' } });
      expect(JSON.stringify((await tables.getTableSnapshot(table)).rows)).not.toContain('PLANTED-BY-COPY');
    });

    it('a copy made with its table fills that copy, and one made alone by an editor of the table the original', async () => {
      const made = ((await kit.request(editor, 'POST', '/api/pages', { space, parentPath: '', title: 'Open poll', kind: 'form', columns: COLUMNS })).json() as { id: string }).id;
      const original = (await storage.getEntryIdByExactPath(space, (await storage.readFreshFormDoc(made)).table))!;
      const whole = (await kit.request(editor, 'POST', `/api/pages/${made}/duplicate`, {})).json() as { id: string; path: string };
      const names = (await storage.readFreshFormDoc(whole.id)).table;
      expect(names.startsWith(whole.path.replace('.form.md', '/'))).toBe(true);
      expect((await kit.request(editor, 'POST', `/api/forms/${whole.id}/submit`, { values: { name: 'To the copy' } })).statusCode).toBe(201);
      expect(JSON.stringify((await tables.getTableSnapshot((await storage.getEntryIdByExactPath(space, names))!)).rows)).toContain('To the copy');
      const alone = (await kit.request(editor, 'POST', `/api/pages/${made}/copy`, { toSpace: space, toParentPath: '', includeChildren: false })).json() as { id: string };
      expect((await kit.request(editor, 'POST', `/api/forms/${alone.id}/submit`, { values: { name: 'To the original' } })).statusCode).toBe(201);
      const rows = JSON.stringify((await tables.getTableSnapshot(original)).rows);
      expect(rows).toContain('To the original');
      expect(rows).not.toContain('To the copy');
    });

    it('a form copied inside a folder page fills the table copied with it', async () => {
      await fs.mkdir(path.join(storage.getSpaceDir(space), 'survey'));
      await fs.writeFile(path.join(storage.getSpaceDir(space), 'survey/index.md'), '# Survey\n');
      await storage.scanSpace(space);
      await kit.request(editor, 'POST', '/api/pages', { space, parentPath: 'survey', title: 'Inner', kind: 'form', columns: COLUMNS });
      const home = (await storage.getEntryIdByExactPath(space, 'survey/index.md'))!;
      const copy = (await kit.request(editor, 'POST', `/api/pages/${home}/duplicate`, {})).json() as { path: string };
      const dir = path.posix.dirname(copy.path);
      const inner = (await storage.getEntryIdByExactPath(space, `${dir}/inner.form.md`))!;
      expect((await storage.readFreshFormDoc(inner)).table).toBe(`${dir}/inner/inner.table.md`);
    });
  });

  describe('a form copied in from another space', () => {
    let own: string;
    const TARGET = COLUMNS.map((c) => (c.id === 'verdict' ? { ...c, options: [...c.options!, { value: 'closed-option', color: 'gray' as const }] } : c));

    /** A form of the editor's own space whose table sits at `at/<title>.table.md`, copied into the root of the shared space. */
    async function copyIn(tablePath: string): Promise<string | null> {
      const at = tablePath.slice(0, tablePath.lastIndexOf('/'));
      const title = tablePath.slice(tablePath.lastIndexOf('/') + 1).replace('.table.md', '');
      const made = (await kit.request(editor, 'POST', '/api/pages', { space: own, parentPath: at, title, kind: 'table', columns: COLUMNS })).json() as { id: string; path: string };
      expect(made.path).toBe(tablePath);
      const its = (await kit.request(editor, 'POST', `/api/pages/${made.id}/create-form`)).json() as { id: string };
      const copy = await kit.request(editor, 'POST', `/api/pages/${its.id}/copy`, { toSpace: space, toParentPath: '' });
      return copy.statusCode === 201 ? (copy.json() as { id: string }).id : null;
    }

    beforeAll(async () => {
      own = await kit.space('Own', [[editor, 'admin']]);
    });

    // A copy without its table: neither the table that is in its folder already, nor one made there later, becomes its own.
    it.each(['before', 'after'])('does not write into a restricted table made in the folder of the copy %s it', async (when) => {
      const title = `Poll ${when}`;
      const folder = `poll-${when}`;
      const makeClosed = async () => {
        const made = (await kit.request(owner, 'POST', '/api/pages', { space, parentPath: folder, title, kind: 'table', columns: TARGET })).json() as { id: string; path: string };
        expect(made.path).toBe(`${folder}/${folder}.table.md`);
        await kit.restrict(owner, made.id);
        return made.id;
      };
      const source = (await kit.request(editor, 'POST', '/api/pages', { space: own, parentPath: '', title, kind: 'form', columns: COLUMNS })).json() as { id: string };
      let target = when === 'before' ? await makeClosed() : '';
      const copy = (await kit.request(editor, 'POST', `/api/pages/${source.id}/copy`, { toSpace: space, toParentPath: '', includeChildren: false })).json() as { id: string; path: string };
      expect(copy.path).toBe(`${folder}.form.md`);
      target ||= await makeClosed();
      expect.soft((await kit.request(editor, 'GET', `/api/pages/${copy.id}`)).body).not.toContain('closed-option');
      await kit.request(editor, 'POST', `/api/forms/${copy.id}/submit`, { values: { name: 'PLANTED', verdict: 'promote' } });
      expect(JSON.stringify((await tables.getTableSnapshot(target)).rows)).not.toContain('PLANTED');
    });

    for (const [name, folder] of [['a restricted table', 'hr'], ['a table in .agent', '.agent'], ['an open table', 'open']] as const) {
      it(`does not write into ${name} that has the path it names`, async () => {
        const target = (await kit.request(owner, 'POST', '/api/pages', { space, parentPath: folder, title: 'reviews', kind: 'table', columns: TARGET })).json() as { id: string; path: string };
        if (folder === 'hr') await kit.restrict(owner, target.id);
        expect((await kit.request(editor, 'GET', `/api/tables/${target.id}`)).statusCode).toBe(folder === 'open' ? 200 : 404);
        const copy = await copyIn(target.path);
        // Refusing the copy is as good as not binding it.
        if (!copy) return;
        // A copy keeps nothing of the other space, not even an id that is of no use here.
        expect.soft((await storage.readFreshFormDoc(copy)).tableId).toBeUndefined();
        const seen = (await kit.request(editor, 'GET', `/api/pages/${copy}`)).body;
        await kit.request(editor, 'POST', `/api/forms/${copy}/submit`, { values: { name: 'PLANTED', verdict: 'promote' } });
        const after = await tables.getTableSnapshot(target.id);
        expect.soft(JSON.stringify(after.rows)).not.toContain('PLANTED');
        expect.soft(after.columns.map((c) => c.id)).toEqual(TARGET.map((c) => c.id));
        expect.soft(seen).not.toContain('closed-option');
      });
    }
  });
});
