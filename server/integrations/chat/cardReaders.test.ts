/**
 * A Teams card is seen by the whole conversation: it names no restricted page above the shared one, however that page is
 * stored, and shows no picture that belongs to a restricted page. The composer's submit action, and the signed image
 * route without a session.
 */
import type { FastifyInstance } from 'fastify';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readerKit, type Person } from '../../readerTestKit.js';
import { query } from '../../db/pool.js';
import * as fileOwners from '../../fileOwners.js';
import * as storage from '../../storage.js';
import { handleTeamsActivity } from './teams.js';
import { entraIssuerV2 } from './teamsSso.js';
import { BASE, buildChatTestApp, pathOf } from './testHarness.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
vi.stubEnv('PUBLIC_URL', BASE);

const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const CONFIG = { appId: '11111111-2222-3333-4444-555555555555', tenantId: TENANT, ssoAppId: 'teams-sso', catalogAppId: 'published-app' };

describe('a Teams card around closed pages', () => {
  let kit: Awaited<ReturnType<typeof readerKit>>;
  let app: FastifyInstance;
  let owner: Person;
  let editor: Person;
  let space: string;

  beforeAll(async () => {
    kit = await readerKit();
    app = await buildChatTestApp();
    [owner, editor] = [await kit.person('owner'), await kit.person('editor')];
    space = await kit.space(owner, [[editor, 'editor']]);
    const [provider] = await query<{ id: string }>(
      `INSERT INTO auth_providers (slug, kind, source, display_name, issuer, client_id, enabled) VALUES ('entra-cards', 'oidc', 'db', 'Entra', $1, 'cid', true) RETURNING id`,
      [entraIssuerV2(TENANT)],
    );
    for (const [who, oid] of [[owner, 'oid-owner'], [editor, 'oid-editor']] as const) {
      await query('INSERT INTO user_identities (user_id, provider_id, issuer, subject) VALUES ($1, $2, $3, $4)', [who.user.id, provider.id, entraIssuerV2(TENANT), oid]);
    }
  });
  afterAll(async () => {
    await app?.close();
    await kit?.close();
  });

  /** The card the person `oid` puts into a conversation with the composer. */
  async function shareCard(oid: string, pageId: string): Promise<string> {
    const answer = await handleTeamsActivity(
      {
        type: 'invoke',
        name: 'composeExtension/submitAction',
        channelId: 'msteams',
        from: { id: '29:abc', name: 'Someone', aadObjectId: oid },
        conversation: { tenantId: TENANT },
        channelData: { tenant: { id: TENANT } },
        value: { commandId: 'createDocument', data: { pageId } },
      },
      BASE,
      CONFIG,
    );
    expect(answer.status).toBe(200);
    return JSON.stringify(answer.body);
  }

  it.each([
    ['a page beside the folder of its subpages, as Folio makes it', async () => (await kit.page(owner, space, 'Dismissals')).id, 'dismissals'],
    ['an index.mdx', async () => arrivePage('layoffs/index.mdx', 'Layoffs'), 'layoffs'],
  ])('shows an ellipsis for a restricted parent stored as %s', async (_what, makeParent, folder) => {
    const parent = await makeParent();
    await kit.restrict(owner, parent);
    const child = await kit.page(owner, space, `Room list ${folder.length}`, 'Text.', folder);
    expect((await kit.call(editor, 'GET', `/api/pages/${child.id}`)).status).toBe(404);
    const card = await shareCard('oid-owner', child.id);
    expect(card).toContain('Room list');
    expect.soft(card).toContain('…');
    expect(card.toLowerCase()).not.toContain(folder);
  });

  it('names no folder below a restricted page or in .agent, and still names an open one', async () => {
    const parent = await kit.page(owner, space, 'Closures');
    await kit.restrict(owner, parent.id);
    const deep = await arrivePage('closures/lisbon/rooms.md', 'Rooms');
    const card = await shareCard('oid-owner', deep);
    expect(card).toContain('Rooms');
    expect(card.toLowerCase()).not.toContain('lisbon');

    await arrivePage('.agent/tenders/rules.md', 'Tender rules');
    const rule = await shareCard('oid-owner', (await storage.getEntryIdByExactPath(space, '.agent/tenders/rules.md'))!);
    expect(rule).toContain('Tender rules');
    expect(rule).not.toContain('tenders');

    const open = await shareCard('oid-owner', await arrivePage('kitchen/menu.md', 'Menu'));
    expect(open).toContain('kitchen');
    expect(open).not.toContain('…');
  });

  it('names no folder that a README closed before an index.md stood beside it', async () => {
    const readme = await arrivePage('audits/README.md', 'Audits');
    await kit.restrict(owner, readme);
    await arrivePage('audits/index.md', 'Audits index');
    const card = await shareCard('oid-owner', await arrivePage('audits/plan.md', 'Year plan'));
    expect(card).toContain('Year plan');
    expect(card.toLowerCase()).not.toContain('audits');
  });

  async function arrivePage(relPath: string, title: string): Promise<string> {
    await kit.arrive(space, relPath, `# ${title}\n`);
    return (await storage.getEntryIdByExactPath(space, relPath))!;
  }

  it('draws no cover that belongs to a restricted page', async () => {
    const png = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="red"/></svg>').render().asPng();
    await fs.mkdir(path.join(storage.getSpaceDir(space), 'board'), { recursive: true });
    await fs.writeFile(path.join(storage.getSpaceDir(space), 'board/plan.png'), png);
    await storage.scanSpace(space);
    const closed = await kit.page(owner, space, 'Board papers', '![plan](board/plan.png)');
    await kit.restrict(owner, closed.id);
    expect((await kit.file(editor, space, 'board/plan.png')).status).toBe(404);

    const open = await kit.page(editor, space, 'Lunch menu', 'Soup.');
    /** The picture of the card, read by somebody without a session. */
    const picture = async (oid: string, cover: string) => {
      await kit.ok(editor, 'PUT', `/api/pages/${open.id}`, { cover });
      const url = /"type":"Image","url":"([^"]+)"/.exec(await shareCard(oid, open.id))![1];
      const image = await app.inject(pathOf(url));
      expect(image.statusCode).toBe(200);
      return image.rawPayload.toString('base64');
    };
    const drawing = await picture('oid-owner', 'board/nowhere.png');
    // The editor who chose the cover cannot read the file, and gets the drawing.
    expect(await picture('oid-editor', 'board/plan.png')).toBe(drawing);
    expect((await picture('oid-owner', 'board/plan.png')) === drawing).toBe(true);

    // Without a record of its owner, as a file only a restricted page names. A file open to the space is still drawn.
    await kit.ok(owner, 'POST', `/api/spaces/${space}/files/release`, { path: 'board/plan.png' });
    expect((await kit.file(editor, space, 'board/plan.png')).status).toBe(404);
    expect((await picture('oid-owner', 'board/plan.png')) === drawing).toBe(true);
    // Only `.agent` names it, or it was uploaded to a page there: closed to everybody but the administrators.
    for (const file of ['tender/named.png', 'tender/owned.png']) await fs.cp(path.join(storage.getSpaceDir(space), 'board/plan.png'), path.join(storage.getSpaceDir(space), file));
    const rules = await arrivePage('.agent/pictures.md', 'Pictures\n\n![x](../tender/named.png)');
    expect(await fileOwners.uploadClaim(space, rules, owner.user.id, png).claim('tender/owned.png')).toBe(true);
    for (const file of ['tender/named.png', 'tender/owned.png']) {
      expect((await kit.file(editor, space, file)).status, file).toBe(404);
      expect((await kit.file(owner, space, file)).status, file).toBe(200);
      expect((await picture('oid-owner', file)) === drawing, file).toBe(true);
    }
    // A picture inside an artifact is the artifact's, also while its page is out of the index.
    await kit.arrive(space, 'deck.artifact/artifact.yaml', 'title: Deck\nentry: index.html\n');
    await kit.arrive(space, 'deck.artifact/index.html', '<p>Deck</p>');
    await fs.writeFile(path.join(storage.getSpaceDir(space), 'deck.artifact/slide.png'), png);
    await storage.scanSpace(space);
    const deck = (await storage.getEntryIdByExactPath(space, 'deck.artifact'))!;
    expect((await picture('oid-owner', 'deck.artifact/slide.png')) === drawing).toBe(false);
    await kit.restrict(owner, deck);
    expect((await picture('oid-owner', 'deck.artifact/slide.png')) === drawing).toBe(true);
    await kit.ok(owner, 'PATCH', `/api/spaces/${space}/scan-settings`, { scanIgnore: ['deck.artifact/'] });
    expect(await storage.getEntry(deck)).toBeUndefined();
    expect((await picture('oid-owner', 'deck.artifact/slide.png')) === drawing).toBe(true);
    await fs.writeFile(path.join(storage.getSpaceDir(space), 'open.png'), png);
    await storage.scanSpace(space);
    expect((await picture('oid-owner', 'open.png')) === drawing).toBe(false);
  });
});
