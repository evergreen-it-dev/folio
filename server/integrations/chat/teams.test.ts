/**
 * Teams adapter end to end: Bot Framework JWTs signed with a locally generated key whose JWKS (and
 * OpenID metadata) a stub serves in place of login.botframework.com; link-unfurling invokes into
 * a real Fastify app on a real PG schema; the sign-in popup flow played request by request.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import type { FastifyInstance } from 'fastify';
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWK } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { User } from '../../../shared/contracts.js';
import * as authStore from '../../auth/store.js';
import { deleteTestSpace, setUpTestSchema } from '../../db/testSchema.js';
import * as pageAccess from '../../pageAccess.js';
import * as shares from '../../shares.js';
import * as storage from '../../storage.js';
import type { ChatCard } from './card.js';
import { CONNECT_COOKIE } from './connect.js';
import { BOT_ISSUER, BOT_OPENID_METADATA_URL, __resetTeamsKeysForTests, handleTeamsActivity, resultResponse, teamsCard } from './teams.js';
import { BASE, approveFolioConsent, buildChatTestApp, cookieFrom, makeEntraSignInKit, pathOf, resetChatFetch, sessionCookie, stubChatFetch } from './testHarness.js';
import { verifyTicket } from './ticket.js';
import { __resetTeamsSsoKeysForTests, entraKeysUrl } from './teamsSso.js';

const APP_ID = '00000000-1111-2222-3333-444444444444';
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SERVICE_URL = 'https://smba.trafficmanager.net/emea/';
const JWKS_URL = 'https://login.botframework.com/v1/.well-known/keys';
const ENV: Record<string, string> = { PUBLIC_URL: BASE, FOLIO_TEAMS_APP_ID: APP_ID, FOLIO_TEAMS_TENANT_ID: TENANT, FOLIO_TEAMS_APP_PASSWORD: 'test-client-secret' };

let teardown: () => Promise<void>;
let app: FastifyInstance;
const saved: Record<string, string | undefined> = {};
let privateKey: CryptoKey;
let otherKey: CryptoKey;
let entra: Awaited<ReturnType<typeof makeEntraSignInKit>>;
let jwks: Array<JWK & { endorsements?: string[] }>;
let space: string;
let bob: User;
let bobCookie: string;
let guideId: string;
let secretId: string;

async function botToken(claims: Record<string, unknown> = {}, opts: { kid?: string; key?: CryptoKey; issuer?: string; audience?: string; exp?: string | number } = {}): Promise<string> {
  return new SignJWT({ serviceurl: SERVICE_URL, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: opts.kid ?? 'test-key' })
    .setIssuer(opts.issuer ?? BOT_ISSUER)
    .setAudience(opts.audience ?? APP_ID)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '5m')
    .sign(opts.key ?? privateKey);
}

function invoke(name: string, url: string, extra: { aad?: string | null; state?: string; tenant?: string; serviceUrl?: string; channelId?: string } = {}) {
  return {
    type: 'invoke',
    name,
    channelId: extra.channelId ?? 'msteams',
    serviceUrl: extra.serviceUrl ?? SERVICE_URL,
    from: extra.aad === null ? { id: 'redacted', name: 'redacted' } : { id: '29:abc', name: 'Bob Teams', aadObjectId: extra.aad ?? 'aad-bob' },
    conversation: { tenantId: extra.tenant ?? TENANT },
    channelData: { tenant: { id: extra.tenant ?? TENANT } },
    value: { url, ...(extra.state ? { state: extra.state } : {}) },
  };
}

async function post(activity: unknown, token?: string) {
  return app.inject({
    method: 'POST',
    url: '/api/integrations/teams/messages',
    headers: { 'content-type': 'application/json', ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}) },
    payload: JSON.stringify(activity),
  });
}

const pageUrl = (id: string) => `${BASE}/s/${space}/p/${id}`;

beforeAll(async () => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  teardown = await setUpTestSchema();
  app = await buildChatTestApp();
  entra = await makeEntraSignInKit(TENANT, APP_ID);
  const pair = await generateKeyPair('RS256', { extractable: true });
  privateKey = pair.privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
  const pub = await exportJWK(pair.publicKey);
  const unendorsed = await exportJWK((await generateKeyPair('RS256', { extractable: true })).publicKey);
  jwks = [
    { ...pub, kid: 'test-key', use: 'sig', endorsements: ['msteams', 'skype'] },
    { ...unendorsed, kid: 'webchat-only', use: 'sig', endorsements: ['webchat'] },
  ];

  const stamp = Date.now();
  bob = await authStore.createUser({ email: `teams-bob-${stamp}@test.local`, name: 'Bob', passwordHash: 'x', isAdmin: false });
  bobCookie = await sessionCookie(bob.id);
  const owner = await authStore.createUser({ email: `teams-owner-${stamp}@test.local`, name: 'Owner', passwordHash: 'x', isAdmin: false });
  space = (await storage.createSpace(`Teams Space ${stamp}`, owner.id)).slug;
  await authStore.setMembership(space, owner.id, 'admin');
  await authStore.setMembership(space, bob.id, 'viewer');
  const dir = storage.getRepoDir(space);
  await fs.writeFile(path.join(dir, 'guide.md'), '# Guide\n\nHow we *ship* releases.\n\n## Checklist\n');
  await fs.writeFile(path.join(dir, 'secret.md'), '# Board minutes\n\nConfidential.\n');
  await storage.scanSpace(space);
  guideId = (await storage.getEntryIdByExactPath(space, 'guide.md'))!;
  secretId = (await storage.getEntryIdByExactPath(space, 'secret.md'))!;
  await pageAccess.setAccess(owner, await storage.requireEntry(secretId), 'restricted', []);
});

afterAll(async () => {
  resetChatFetch();
  await app.close();
  await deleteTestSpace(space);
  await teardown();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

beforeEach(() => {
  __resetTeamsKeysForTests();
  __resetTeamsSsoKeysForTests();
  stubChatFetch({
    [BOT_OPENID_METADATA_URL]: () => ({ issuer: BOT_ISSUER, jwks_uri: JWKS_URL, id_token_signing_alg_values_supported: ['RS256'] }),
    [JWKS_URL]: () => ({ keys: jwks }),
    [entraKeysUrl(TENANT)]: () => ({ keys: [entra.jwk] }),
    ...entra.tokenRoute,
  });
});

describe('Bot Framework JWT', () => {
  const activity = () => invoke('composeExtension/queryLink', `${BASE}/s/x/p/y`);

  it('accepts a correctly signed token for this bot', async () => {
    expect((await post(activity(), await botToken())).statusCode).toBe(200);
  });

  it.each([
    ['no Authorization header', async () => undefined, 401],
    ['wrong audience', async () => botToken({}, { audience: 'another-bot' }), 401],
    ['wrong issuer', async () => botToken({}, { issuer: 'https://sts.windows.net/x/' }), 401],
    ['expired (beyond the 5 min skew)', async () => botToken({}, { exp: Math.floor(Date.now() / 1000) - 600 }), 401],
    ['signed by an unknown key', async () => botToken({}, { key: otherKey }), 401],
    ['unknown key id', async () => botToken({}, { kid: 'nope' }), 401],
    ['key not endorsed for msteams', async () => botToken({}, { kid: 'webchat-only' }), 403],
    ['serviceurl claim of another service', async () => botToken({ serviceurl: 'https://evil.example.net/' }), 403],
    ['camel-case serviceUrl instead of the signed serviceurl claim', async () => botToken({ serviceurl: undefined, serviceUrl: SERVICE_URL }), 403],
  ])('refuses: %s', async (_label, token, status) => {
    expect((await post(activity(), await token())).statusCode).toBe(status);
  });

  it('refuses an unsigned token', async () => {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const forged = `${b64({ alg: 'none', kid: 'test-key' })}.${b64({ iss: BOT_ISSUER, aud: APP_ID, serviceurl: SERVICE_URL, exp: 9999999999 })}.`;
    expect((await post(activity(), forged)).statusCode).toBe(401);
  });

  it('refuses another tenant', async () => {
    const res = await post(invoke('composeExtension/queryLink', pageUrl(guideId), { tenant: 'ffffffff-0000-0000-0000-000000000000' }), await botToken());
    expect(res.statusCode).toBe(403);
  });
});

describe('composeExtension/queryLink', () => {
  it('unconnected: an auth response; the sign-in popup flow then links this Teams user only', async () => {
    const first = await post(invoke('composeExtension/queryLink', pageUrl(guideId)), await botToken());
    expect(first.statusCode).toBe(200);
    const ext = first.json().composeExtension;
    expect(ext.type).toBe('auth');
    const action = ext.suggestedActions.actions[0];
    expect(action).toMatchObject({ type: 'openUrl', title: 'Connect Folio' });
    expect(JSON.stringify(first.json())).not.toContain('Guide');
    const signIn = new URL(action.value);
    expect(signIn.origin + signIn.pathname).toBe(`${BASE}/api/integrations/teams/connect`);
    expect(verifyTicket(signIn.searchParams.get('ticket')!)).toMatchObject({ tenantId: TENANT, platformUserId: 'aad-bob', platformUserName: 'Bob Teams' });

    const start = await app.inject({ method: 'GET', url: pathOf(action.value) });
    expect(start.statusCode).toBe(302);
    // Identity step: the Microsoft sign-in must be the Teams user of the ticket (checked in teamsSso.test.ts for the other cases).
    const signed = await entra.signIn(app, start, { oid: 'aad-bob', name: 'Bob Teams' });
    if ('stopped' in signed) throw new Error(`sign-in stopped: ${signed.stopped.statusCode}`);
    expect(signed.page).toContain('Bob Teams');
    expect(new URL(signed.authorizeUrl).searchParams.get('client_id')).toBe('folio_chat_teams');
    const connectCookie = signed.cookie;
    const back = await approveFolioConsent(app, signed.authorizeUrl, bobCookie);
    const finish = await app.inject({ method: 'GET', url: pathOf(back), headers: { cookie: connectCookie } });
    expect(finish.statusCode).toBe(200);
    expect(finish.headers['content-security-policy']).toContain("script-src https://res.cdn.office.net 'nonce-");
    expect(finish.body).toContain('authentication.notifySuccess');
    const magic = /data-code="([^"]+)"/.exec(finish.body)![1];

    // Still unlinked until Teams hands the code back — and only for the Teams user it was made for.
    const intruder = await post(invoke('composeExtension/queryLink', pageUrl(guideId), { aad: 'aad-mallory', state: magic }), await botToken());
    expect(intruder.json().composeExtension.type).toBe('auth');

    const linked = await post(invoke('composeExtension/queryLink', pageUrl(guideId), { state: magic }), await botToken());
    const result = linked.json().composeExtension;
    expect(result.type).toBe('result');
    expect(result.suggestedActions.actions[0]).toEqual({ type: 'setCachePolicy', value: '{"type":"no-cache"}' });
    const attachment = result.attachments[0];
    expect(attachment.contentType).toBe('application/vnd.microsoft.card.adaptive');
    expect(attachment.preview.contentType).toBe('application/vnd.microsoft.card.adaptive');
    expect(attachment.content.version).toBe('1.3');
    expect(JSON.stringify(attachment.content)).toContain('📄 Guide');
    expect(attachment.content.actions).toEqual([{ type: 'Action.OpenUrl', title: 'Open in Folio', url: pageUrl(guideId) }]);

    const composerConfig = { appId: APP_ID, tenantId: TENANT, ssoAppId: 'teams-sso', catalogAppId: 'published-app' };
    const submit = { ...invoke('composeExtension/submitAction', ''), value: { commandId: 'createDocument', data: { pageId: guideId } } };
    const composed = await handleTeamsActivity(submit, BASE, composerConfig);
    expect(composed.status).toBe(200);
    expect(composed.body).toMatchObject({ composeExtension: { type: 'result' } });
    expect(JSON.stringify(composed.body)).toContain('https://teams.microsoft.com/l/task/published-app?');
    const imageFrom = (response: typeof composed) => /"type":"Image","url":"([^\"]+)"/.exec(JSON.stringify(response.body))?.[1];
    const signedImage = imageFrom(composed)!;
    expect(signedImage).toMatch(/\/a\/teams-card\/[^?]+\.png$/);
    const png = await app.inject(pathOf(signedImage));
    expect(png.statusCode).toBe(200);
    expect(png.headers['content-type']).toBe('image/png');
    expect((await app.inject(pathOf(signedImage).replace(/\.png$/, 'invalid.png'))).statusCode).toBe(404);
    expect((await app.inject('/a/teams-card/image.png')).statusCode).toBe(404);

    const guide = await storage.requireEntry(guideId);
    const coverUrl = 'https://cdn.example.org/guide-cover.png';
    try {
      await storage.setDocIconCover(guide, undefined, coverUrl, guide.body ?? '');
      expect(imageFrom(await handleTeamsActivity(submit, BASE, composerConfig))).toBe(coverUrl);
      expect((await app.inject(pathOf(signedImage))).statusCode).toBe(404);

      const cover = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><rect width="80" height="40" fill="red"/></svg>').render().asPng();
      await fs.writeFile(path.join(storage.getRepoDir(space), 'guide-cover.png'), cover);
      const updated = await storage.requireEntry(guideId);
      await storage.setDocIconCover(updated, undefined, 'guide-cover.png', guide.body ?? '');
      const repositoryImage = imageFrom(await handleTeamsActivity(submit, BASE, composerConfig))!;
      const coverResponse = await app.inject(pathOf(repositoryImage));
      expect(coverResponse.statusCode).toBe(200);
      expect(coverResponse.rawPayload.equals(png.rawPayload)).toBe(false);
    } finally {
      await storage.setDocIconCover(await storage.requireEntry(guideId), undefined, undefined, guide.body ?? '');
    }

    const board = await storage.createPage({ space, parentPath: '', title: 'Teams demo board', kind: 'board' });
    await storage.writeBoardSvg(board.id, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><rect width="400" height="200" fill="#8b5cf6"/></svg>');
    const withBoard = await handleTeamsActivity({ ...submit, value: { commandId: 'createBoard', data: { pageId: board.id } } }, BASE, composerConfig);
    const boardImage = await app.inject(pathOf(imageFrom(withBoard)!));
    expect(boardImage.statusCode).toBe(200);
    expect(boardImage.rawPayload.equals(png.rawPayload)).toBe(false);
    expect(JSON.stringify(withBoard.body)).not.toContain('Whiteboard:');

    const denied = { ...submit, value: { ...submit.value, data: JSON.stringify({ pageId: secretId }) } };
    expect((await handleTeamsActivity(denied, BASE, composerConfig)).status).toBe(404);

    // the code is single use
    const replay = await post(invoke('composeExtension/queryLink', pageUrl(guideId), { aad: 'aad-other', state: magic }), await botToken());
    expect(replay.json().composeExtension.type).toBe('auth');
  });

  it('connected: a restricted page gives the title-less card', async () => {
    const res = await post(invoke('composeExtension/queryLink', pageUrl(secretId)), await botToken());
    const body = JSON.stringify(res.json());
    expect(res.json().composeExtension.type).toBe('result');
    expect(body).not.toContain('Board minutes');
    expect(body).toContain('Folio page');
  });

  it('a link that is not Folio\'s gets an empty result', async () => {
    const res = await post(invoke('composeExtension/queryLink', 'https://elsewhere.example.net/a'), await botToken());
    expect(res.json()).toEqual({ composeExtension: { type: 'result', attachmentLayout: 'list', attachments: [] } });
  });
});

describe('composer actions', () => {
  it('opens the appropriate editor dialog for a signed request from the configured tenant', async () => {
    const prior = process.env.FOLIO_TEAMS_SSO_APP_ID;
    process.env.FOLIO_TEAMS_SSO_APP_ID = '88888888-8888-4888-8888-888888888888';
    try {
      const action = { ...invoke('composeExtension/fetchTask', ''), value: { commandId: 'createBoard' } };
      const response = await post(action, await botToken());
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ task: { type: 'continue', value: { title: 'Create Folio board', url: `${BASE}/teams/compose?kind=board&app=${APP_ID}` } } });
      expect((await post(action)).statusCode).toBe(401);
      const foreign = { ...action, channelData: { tenant: { id: 'redacted' } } };
      expect((await post(foreign, await botToken())).statusCode).toBe(403);
    } finally {
      if (prior === undefined) delete process.env.FOLIO_TEAMS_SSO_APP_ID;
      else process.env.FOLIO_TEAMS_SSO_APP_ID = prior;
    }
  });
});

describe('composeExtension/anonymousQueryLink (zero install)', () => {
  it('a share link unfurls without any identity; a member page asks to sign in with a content-free card', async () => {
    const link = await shares.createShareLink(guideId, bob.id, 'view', BASE);
    const anonymous = (url: string) => ({
      ...invoke('composeExtension/anonymousQueryLink', url, { aad: null, tenant: 'redacted' }),
      channelData: { tenant: { id: ' redacted' } },
    });
    const shared = await post(anonymous(link.url), await botToken());
    expect(shared.statusCode).toBe(200);
    expect(shared.json().composeExtension.type).toBe('result');
    expect(JSON.stringify(shared.json())).toContain('Guide');

    const member = await post(anonymous(pageUrl(guideId)), await botToken());
    expect(member.statusCode).toBe(200);
    const ext = member.json().composeExtension;
    expect(ext.type).toBe('auth');
    expect(ext.attachments[0].contentType).toBe('application/vnd.microsoft.card.adaptive');
    expect(JSON.stringify(ext)).not.toContain('Guide');
  });

  it('a share link card carries the public preview image; an internal page card never carries one', async () => {
    const link = await shares.createShareLink(guideId, bob.id, 'view', BASE);
    const anonymous = (url: string) => ({
      ...invoke('composeExtension/anonymousQueryLink', url, { aad: null, tenant: 'redacted' }),
      channelData: { tenant: { id: ' redacted' } },
    });
    const shared = JSON.stringify((await post(anonymous(link.url), await botToken())).json());
    expect(shared).toContain('/api/link-preview/image.png?page=');
    expect(shared).toContain('application/vnd.microsoft.card.thumbnail');

    const member = JSON.stringify((await post(invoke('composeExtension/queryLink', pageUrl(guideId)), await botToken())).json());
    expect(member).not.toContain('image.png');
    expect(member).not.toContain('"type":"Image"');
    expect(member).not.toContain('/a/teams-card');
  });

  it('rejects redaction on an identified invoke and an explicit foreign tenant on an anonymous invoke', async () => {
    const identified = invoke('composeExtension/queryLink', pageUrl(guideId), { tenant: 'redacted' });
    expect((await post(identified, await botToken())).statusCode).toBe(403);

    const foreign = invoke('composeExtension/anonymousQueryLink', pageUrl(guideId), { aad: null, tenant: 'redacted' });
    foreign.conversation.tenantId = 'ffffffff-0000-0000-0000-000000000000';
    expect((await post(foreign, await botToken())).statusCode).toBe(403);
  });
});

describe('Adaptive Card', () => {
  it('renders the card model (snapshot); page text only ever in TextRun', () => {
    const card: ChatCard = {
      status: 'ok',
      url: 'https://folio.example.com/s/eng/p/01ABC',
      title: 'Release *process*',
      icon: '🚀',
      kind: 'doc',
      breadcrumb: ['Engineering', 'Handbook'],
      excerpt: 'How we ship [releases](javascript:alert(1)).',
      headings: ['Prepare', 'Ship'],
      tags: ['release'],
      updatedAt: '2026-10-15T09:30:00.000Z',
      updatedBy: 'Ada',
      access: 'member',
    };
    expect(teamsCard(card)).toMatchInlineSnapshot(`
      {
        "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
        "actions": [
          {
            "title": "Open in Folio",
            "type": "Action.OpenUrl",
            "url": "https://folio.example.com/s/eng/p/01ABC",
          },
        ],
        "body": [
          {
            "inlines": [
              {
                "text": "🚀 Release *process*",
                "type": "TextRun",
                "weight": "Bolder",
              },
            ],
            "type": "RichTextBlock",
          },
          {
            "inlines": [
              {
                "isSubtle": true,
                "size": "Small",
                "text": "Engineering / Handbook · Updated 2026-10-15 by Ada",
                "type": "TextRun",
              },
            ],
            "spacing": "Small",
            "type": "RichTextBlock",
          },
          {
            "inlines": [
              {
                "text": "How we ship [releases](javascript:alert(1)).",
                "type": "TextRun",
              },
            ],
            "spacing": "Small",
            "type": "RichTextBlock",
          },
          {
            "inlines": [
              {
                "text": "• Prepare
      • Ship",
                "type": "TextRun",
              },
            ],
            "spacing": "Small",
            "type": "RichTextBlock",
          },
          {
            "inlines": [
              {
                "isSubtle": true,
                "size": "Small",
                "text": "#release",
                "type": "TextRun",
              },
            ],
            "spacing": "Small",
            "type": "RichTextBlock",
          },
        ],
        "type": "AdaptiveCard",
        "version": "1.3",
      }
    `);
  });
  const base: ChatCard = {
    status: 'ok',
    url: 'https://folio.example.com/share/tok',
    title: 'Year Review',
    icon: '📄',
    kind: 'doc',
    breadcrumb: ['Strategy'],
    excerpt: 'word '.repeat(80).trim(),
    headings: ['One', 'Two', 'Three', 'Four', 'Five', 'Six'],
    updatedAt: '2026-12-15T09:30:00.000Z',
    access: 'share',
  };
  const texts = (card: Record<string, unknown>) =>
    (card.body as Array<Record<string, unknown>>).map((el) => (el.inlines ? (el.inlines as Array<{ text: string }>)[0].text : `[${String(el.type)}]`));

  it('with an image: picture on top, a two-line snippet, no headings list', () => {
    const body = texts(teamsCard(base, 'https://folio.example.com/api/link-preview/image.png?page=x'));
    expect(body[0]).toBe('[Image]');
    expect(body[1]).toBe('📄 Year Review');
    expect(body).toHaveLength(4);
    expect(body[3].length).toBeLessThanOrEqual(140);
    expect(body[3].endsWith('…')).toBe(true);
    expect(body.join('\n')).not.toContain('• One');
  });

  it('without an image: a three-line snippet and at most four headings', () => {
    const body = texts(teamsCard(base));
    expect(body).not.toContain('[Image]');
    expect(body[2].length).toBeLessThanOrEqual(210);
    expect(body[3].split('\n')).toEqual(['• One', '• Two', '• Three', '• Four']);
  });

  it('the compose-box preview is a thumbnail card when there is an image, an adaptive card otherwise', () => {
    const withImage = resultResponse(base, undefined, 'https://folio.example.com/i.png') as { composeExtension: { attachments: Array<{ preview: { contentType: string; content: { images: unknown[] } } }> } };
    expect(withImage.composeExtension.attachments[0].preview.contentType).toBe('application/vnd.microsoft.card.thumbnail');
    expect(withImage.composeExtension.attachments[0].preview.content.images).toHaveLength(1);
    const without = resultResponse(base) as typeof withImage;
    expect(without.composeExtension.attachments[0].preview.contentType).toBe('application/vnd.microsoft.card.adaptive');
  });
});
