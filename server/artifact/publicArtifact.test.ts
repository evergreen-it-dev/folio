/**
 * An artifact in front of a reader without an account, and in front of one who lost access: its manifest (source link,
 * properties) stays with the members, and a link of its frame ends with the access it was made for.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PageDoc } from '../../shared/contracts.js';
import { query } from '../db/pool.js';
import { ANONYMOUS, publicReaderKit, type Person } from '../publicReaderTestKit.js';

const SOURCE_URL = 'https://files.acme.example/reports/q3?key=private-download-key';

let kit: Awaited<ReturnType<typeof publicReaderKit>>;
let owner: Person;
beforeAll(async () => {
  kit = await publicReaderKit();
  owner = await kit.person('owner');
}, 60_000);
afterAll(async () => kit?.close(), 60_000);

async function artifact(space: string): Promise<{ id: string; path: string }> {
  const { page } = await kit.ok(owner, 'POST', `/api/spaces/${space}/artifacts`, {
    title: 'Report',
    html: '<!doctype html><html><head><title>Report</title></head><body>first version</body></html>',
    sourceUrl: SOURCE_URL,
    origin: 'claude',
    properties: { budget_owner: 'robin-internal' },
  });
  return page;
}
const siteFrame = async (space: string, id: string): Promise<PageDoc> => (await kit.ok(ANONYMOUS, 'GET', `/api/public/spaces/${space}/pages/${id}`)).page;
const shareFrame = async (token: string): Promise<PageDoc> => (await kit.ok(ANONYMOUS, 'GET', `/api/share/${token}`)).page;

describe('the manifest of an artifact', () => {
  it('is not served to a visitor of the public site or a guest of a share link, by the frame address or as a file', async () => {
    const space = await kit.space(owner);
    const page = await artifact(space);
    const { token } = await kit.share(owner, page.id);
    await kit.publish(owner, space);

    const frames = { site: await siteFrame(space, page.id), share: await shareFrame(token) };
    for (const [reader, doc] of Object.entries(frames)) {
      // The control: the page itself withholds the source from these readers and does not list the manifest.
      expect(doc.artifact!.source, reader).toBeUndefined();
      expect(JSON.stringify(doc), reader).not.toContain('private-download-key');
      expect(JSON.stringify(doc), reader).not.toContain('robin-internal');
      expect(doc.artifact!.files.map((f) => f.path), reader).not.toContain('artifact.yaml');

      const manifest = await kit.call(ANONYMOUS, 'GET', doc.artifact!.src!.replace(/index\.html$/, 'artifact.yaml'));
      expect.soft(manifest.text, `${reader}, frame address`).not.toContain('private-download-key');
      expect.soft(manifest.text, `${reader}, frame address`).not.toContain('robin-internal');
    }
    for (const query of ['', `?share=${token}`]) {
      const file = await kit.call(ANONYMOUS, 'GET', `/files/${space}/${page.path}/artifact.yaml${query}`);
      expect.soft(file.text, `file${query && ' of the share'}`).not.toContain('private-download-key');
      // Refused by its name, not only missing: where the file system ignores case, this is the same file.
      expect.soft((await kit.call(ANONYMOUS, 'GET', `/files/${space}/${page.path}/ARTIFACT.yaml${query}`)).status).toBe(403);
    }
  }, 60_000);
});

describe('the frame address of an artifact', () => {
  const replaceWith = (id: string, text: string) => kit.ok(owner, 'PUT', `/api/pages/${id}/artifact`, { html: `<html><head></head><body>${text}</body></html>` });

  it('stops working for a member who was removed from the space', async () => {
    const space = await kit.space(owner);
    const member = await kit.person('member');
    await kit.ok(owner, 'PUT', `/api/spaces/${space}/members/${member.user.id}`, { role: 'viewer' });
    const page = await artifact(space);
    const { src } = (await kit.ok<PageDoc>(member, 'GET', `/api/pages/${page.id}`)).artifact!;
    expect((await kit.call(ANONYMOUS, 'GET', src!)).text).toContain('first version');

    await kit.ok(owner, 'DELETE', `/api/spaces/${space}/members/${member.user.id}`);
    await replaceWith(page.id, 'written after the removal');
    await kit.ok(owner, 'PUT', `/api/pages/${page.id}/artifact/state`, { shared: true, key: 'plan', value: 'shared after the removal' });

    expect((await kit.call(member, 'GET', `/api/pages/${page.id}`)).status).toBe(404); // the control
    const frame = await kit.call(ANONYMOUS, 'GET', src!);
    expect.soft(frame.text).not.toContain('written after the removal');
    expect.soft(frame.text).not.toContain('shared after the removal');
  }, 60_000);

  it('stops working for a person whose account was deactivated', async () => {
    const space = await kit.space(owner);
    const member = await kit.person('member');
    await kit.ok(owner, 'PUT', `/api/spaces/${space}/members/${member.user.id}`, { role: 'viewer' });
    const page = await artifact(space);
    const { src } = (await kit.ok<PageDoc>(member, 'GET', `/api/pages/${page.id}`)).artifact!;
    await query('UPDATE users SET disabled = true WHERE id = $1', [member.user.id]);
    expect((await kit.call(ANONYMOUS, 'GET', src!)).status).toBe(403);
  }, 60_000);

  it('opens nothing through another way in: a guest of a link does not keep it because the site is public, nor the other way round', async () => {
    const space = await kit.space(owner);
    const page = await artifact(space);
    const link = await kit.share(owner, page.id);
    await kit.publish(owner, space);
    const [guest, visitor] = [(await shareFrame(link.token)).artifact!.src!, (await siteFrame(space, page.id)).artifact!.src!];
    for (const src of [guest, visitor]) expect((await kit.call(ANONYMOUS, 'GET', src)).text).toContain('first version'); // the control
    expect(guest).not.toContain(link.token);
    expect(Buffer.from(guest.split('/')[2].split('.')[0], 'base64url').toString()).not.toContain(link.token);
    await kit.ok(owner, 'DELETE', `/api/shares/${link.id}`);
    expect((await kit.call(ANONYMOUS, 'GET', guest)).status).toBe(403);
    expect((await kit.call(ANONYMOUS, 'GET', visitor)).status).toBe(200);
  }, 60_000);

  it.each(['the share link is revoked', 'the site is taken offline', 'the page is restricted'])('stops working for a reader without an account when %s', async (change) => {
    const space = await kit.space(owner);
    const page = await artifact(space);
    let src: string;
    if (change === 'the share link is revoked') {
      const link = await kit.share(owner, page.id);
      src = (await shareFrame(link.token)).artifact!.src!;
      await kit.ok(owner, 'DELETE', `/api/shares/${link.id}`);
      expect((await kit.call(ANONYMOUS, 'GET', `/api/share/${link.token}`)).status).toBe(404);
    } else {
      await kit.publish(owner, space);
      src = (await siteFrame(space, page.id)).artifact!.src!;
      if (change === 'the site is taken offline') await kit.ok(owner, 'PATCH', `/api/spaces/${space}`, { visibility: 'private' });
      else await kit.ok(owner, 'PUT', `/api/pages/${page.id}/access`, { visibility: 'restricted', grants: [] });
      expect((await kit.call(ANONYMOUS, 'GET', `/api/public/spaces/${space}/pages/${page.id}`)).status).toBe(404);
    }
    await replaceWith(page.id, 'written after the change');
    const frame = await kit.call(ANONYMOUS, 'GET', src);
    expect(frame.text).not.toContain('written after the change');
    expect(frame.status).toBe(403);
  }, 60_000);
});
