/**
 * Microsoft Teams adapter of the chat link previews: a Bot Framework messaging endpoint that
 * answers the link-unfurling invokes of a message extension (learn.microsoft.com, Teams
 * "Link unfurling" and "Zero install link unfurling").
 *
 *   POST /api/integrations/teams/messages
 *
 * Authentication (Bot Framework "Authenticate requests from the Bot Connector service"): the
 * `Authorization: Bearer` JWT must be RS256-signed by a key from the Bot Connector's OpenID
 * metadata (https://login.botframework.com/v1/.well-known/openidconfiguration → jwks_uri; cached
 * 12 h, refetched at most every 5 min for an unknown key id), whose `endorsements` include the
 * activity's channelId; issuer https://api.botframework.com; audience = FOLIO_TEAMS_APP_ID;
 * 5 minutes clock skew; its `serviceurl` claim equal to the activity's serviceUrl. Anything else
 * is a 401/403 before the activity is looked at. An identified request must be from
 * FOLIO_TEAMS_TENANT_ID. Teams may redact the tenant on a zero-install request.
 *
 * Invokes (answered in the HTTP response itself — no outbound call, so the app password is not
 * needed for previews):
 *   composeExtension/queryLink           a link pasted by a Teams user: the card for their linked
 *                                        Folio user; not linked → an `auth` response whose sign-in
 *                                        URL carries a signed ticket (ticket.ts). After the popup,
 *                                        Teams re-sends the query with `value.state` = the one-time
 *                                        code, which completes the link (links.completeTeamsLink).
 *   composeExtension/anonymousQueryLink  zero-install: no identity. Share links and public pages get
 *                                        their card; anything else an `auth` response with a
 *                                        pre-auth card (Teams adds its own sign-in button).
 * The card is an Adaptive Card 1.3 (the link-unfurling limit), with the same card as preview, and
 * `setCachePolicy: no-cache`: Teams would otherwise cache a result for 30 minutes, and a card
 * built for one person must not be reused for another.
 */
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from 'jose';
import { getEntry } from '../../storage.js';
import { generatedPreviewUrl } from '../../linkPreviewImage.js';
import { shareCover } from '../../shareMeta.js';
import { buildCardForTarget, classifyFolioUrl, type ChatCardResult, type FolioTarget } from './card.js';
import { teamsConfig, type TeamsConfig } from './config.js';
import { chatFetch } from './http.js';
import { completeTeamsLink, resolveLinkedUser } from './links.js';
import {
  CONNECT_FOLIO,
  NOACCESS_TEXT,
  NOACCESS_TITLE,
  OPEN_IN_FOLIO,
  RESTRICTED_NOTE,
  SIGNIN_TEXT,
  breadcrumbLine,
  cutAtWord,
  metaLine,
  tagsText,
  truncate,
} from './render.js';
import { signTicket } from './ticket.js';
import { teamsCardImageUrl } from './teamsCardImage.js';
import { teamsComposerCommands } from './teamsCommands.js';
import { mapTeamsUser } from './teamsSso.js';

export const BOT_OPENID_METADATA_URL = 'https://login.botframework.com/v1/.well-known/openidconfiguration';
/** Who may frame the Teams tab pages (/teams/*): Teams' clients on the web, desktop (webview), GCC and the Microsoft 365 hosts. */
export const TEAMS_FRAME_ANCESTORS =
  "frame-ancestors 'self' https://teams.microsoft.com https://*.teams.microsoft.com https://*.teams.microsoft.us https://*.skype.com https://*.cloud.microsoft https://*.office.com https://*.microsoft365.com https://outlook.office.com https://outlook.office365.com";

export const BOT_ISSUER = 'https://api.botframework.com';
const KEY_CACHE_MS = 12 * 60 * 60 * 1000;
const KEY_REFETCH_MIN_MS = 5 * 60 * 1000;
const CLOCK_TOLERANCE_SECONDS = 5 * 60;
const ADAPTIVE = 'application/vnd.microsoft.card.adaptive';
const THUMBNAIL = 'application/vnd.microsoft.card.thumbnail';

// ---------------------------------------------------------------------------
// Bot Framework JWT
// ---------------------------------------------------------------------------

type BotJwk = JWK & { kid?: string; endorsements?: string[] };

let keyCache: { keys: BotJwk[]; fetchedAt: number } | null = null;
let lastFetchAt = 0;

async function fetchKeys(): Promise<BotJwk[]> {
  lastFetchAt = Date.now();
  const meta = (await (await chatFetch(BOT_OPENID_METADATA_URL)).json()) as { jwks_uri?: unknown; issuer?: unknown };
  if (typeof meta.jwks_uri !== 'string' || !meta.jwks_uri.startsWith('https://')) throw new Error('bot framework metadata has no https jwks_uri');
  const jwks = (await (await chatFetch(meta.jwks_uri)).json()) as { keys?: unknown };
  if (!Array.isArray(jwks.keys)) throw new Error('bot framework jwks has no keys');
  const keys = jwks.keys as BotJwk[];
  keyCache = { keys, fetchedAt: Date.now() };
  return keys;
}

async function keyFor(kid: string): Promise<BotJwk | undefined> {
  const fresh = keyCache && Date.now() - keyCache.fetchedAt < KEY_CACHE_MS;
  let keys = fresh ? keyCache!.keys : await fetchKeys();
  let found = keys.find((k) => k.kid === kid);
  if (!found && fresh && Date.now() - lastFetchAt > KEY_REFETCH_MIN_MS) {
    keys = await fetchKeys();
    found = keys.find((k) => k.kid === kid);
  }
  return found;
}

export function __resetTeamsKeysForTests(): void {
  keyCache = null;
  lastFetchAt = 0;
}

export type BotAuthResult = { ok: true } | { ok: false; status: 401 | 403; reason: string };

/** Validates the Bot Connector's JWT for `activity` (see the module doc for every check). */
export async function verifyBotFrameworkRequest(authorization: string | undefined, activity: { channelId?: unknown; serviceUrl?: unknown }, appId: string): Promise<BotAuthResult> {
  if (!authorization?.startsWith('Bearer ')) return { ok: false, status: 401, reason: 'missing bearer token' };
  const token = authorization.slice('Bearer '.length).trim();
  let kid: string | undefined;
  try {
    const header = decodeProtectedHeader(token);
    if (header.alg !== 'RS256') return { ok: false, status: 401, reason: 'unexpected alg' };
    kid = header.kid;
  } catch {
    return { ok: false, status: 401, reason: 'malformed token' };
  }
  if (!kid) return { ok: false, status: 401, reason: 'no key id' };
  let jwk: BotJwk | undefined;
  try {
    jwk = await keyFor(kid);
  } catch {
    return { ok: false, status: 401, reason: 'signing keys unavailable' };
  }
  if (!jwk) return { ok: false, status: 401, reason: 'unknown signing key' };
  const channelId = typeof activity.channelId === 'string' ? activity.channelId : '';
  if (!channelId || !Array.isArray(jwk.endorsements) || !jwk.endorsements.includes(channelId)) {
    return { ok: false, status: 403, reason: 'key not endorsed for this channel' };
  }
  try {
    const { endorsements: _e, ...plainJwk } = jwk;
    const key = await importJWK({ ...plainJwk, alg: 'RS256' }, 'RS256');
    const { payload } = await jwtVerify(token, key, { issuer: BOT_ISSUER, audience: appId, algorithms: ['RS256'], clockTolerance: CLOCK_TOLERANCE_SECONDS });
    if (typeof activity.serviceUrl !== 'string' || payload.serviceurl !== activity.serviceUrl) return { ok: false, status: 403, reason: 'serviceUrl mismatch' };
    return { ok: true };
  } catch {
    return { ok: false, status: 401, reason: 'invalid token' };
  }
}

// ---------------------------------------------------------------------------
// Adaptive Cards (1.3). User content only ever goes in TextRun (no markdown is interpreted there).
// ---------------------------------------------------------------------------

type Element = Record<string, unknown>;

function runs(text: string, style: Record<string, unknown> = {}): Element {
  return { type: 'RichTextBlock', inlines: [{ type: 'TextRun', text, ...style }] };
}

function tight(el: Element): Element {
  return { ...el, spacing: 'Small' };
}

function adaptive(body: Element[], url?: string, actionTitle = OPEN_IN_FOLIO): Element {
  return {
    type: 'AdaptiveCard',
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    version: '1.3',
    body,
    ...(url ? { actions: [{ type: 'Action.OpenUrl', title: actionTitle, url }] } : {}),
  };
}

/** Snippet length: about two lines under an image, three without one (cut on a word boundary). */
export const SNIPPET_WITH_IMAGE = 140;
export const SNIPPET_PLAIN = 210;
const MAX_HEADINGS = 4;

/** The one card of every Folio link (internal page, share link, public page): same layout, image on top when there is one. */
export function teamsCard(card: ChatCardResult, image?: string): Element {
  if (card.status !== 'ok') {
    return adaptive([runs(`🔒 ${NOACCESS_TITLE}`, { weight: 'Bolder', size: 'Medium' }), runs(card.status === 'signin' ? SIGNIN_TEXT : NOACCESS_TEXT, { isSubtle: true })], card.url);
  }
  // Compact on purpose: Teams already frames the card with the app name, so the title is normal size and
  // where / what / when share one subtle line; blocks sit close together.
  const body: Element[] = [];
  if (image) body.push({ type: 'Image', url: image, altText: truncate(card.title, 200), size: 'Stretch' });
  body.push({ ...runs(truncate(`${card.icon} ${card.title}`, 200), { weight: 'Bolder' }), ...(image ? { spacing: 'Small' } : {}) });
  const meta = metaLine(card);
  if (meta) body.push(tight(runs(truncate(meta, 400), { isSubtle: true, size: 'Small' })));
  if (card.limited) body.push(tight(runs(RESTRICTED_NOTE, { isSubtle: true, size: 'Small' })));
  if (card.excerpt) body.push(tight(runs(cutAtWord(card.excerpt, image ? SNIPPET_WITH_IMAGE : SNIPPET_PLAIN))));
  if (!image) {
    if (card.headings?.length) body.push(tight(runs(card.headings.slice(0, MAX_HEADINGS).map((h) => `• ${truncate(h, 80)}`).join('\n'))));
    const tags = tagsText(card);
    if (tags) body.push(tight(runs(truncate(tags, 200), { isSubtle: true, size: 'Small' })));
  }
  return adaptive(body, card.url);
}

/** Compose-box preview: a thumbnail card with the page image when there is one, else title and breadcrumb. */
function previewCard(card: ChatCardResult, image?: string): { contentType: string; content: Element } {
  if (card.status === 'ok' && image) {
    const crumb = breadcrumbLine(card);
    return {
      contentType: THUMBNAIL,
      content: { title: truncate(`${card.icon} ${card.title}`, 200), ...(crumb ? { text: truncate(crumb, 300) } : {}), images: [{ url: image, alt: truncate(card.title, 200) }] },
    };
  }
  if (card.status !== 'ok') return { contentType: ADAPTIVE, content: adaptive([runs(`🔒 ${NOACCESS_TITLE}`, { weight: 'Bolder' })]) };
  const body: Element[] = [runs(truncate(`${card.icon} ${card.title}`, 200), { weight: 'Bolder' })];
  const crumb = breadcrumbLine(card);
  if (crumb) body.push(runs(truncate(crumb, 300), { isSubtle: true, size: 'Small' }));
  return { contentType: ADAPTIVE, content: adaptive(body) };
}

/**
 * The picture for a card, or undefined. Only for share links and public pages, whose OG image URL is public by
 * design (same renderer and same route as og:image; the share token or the public-page rule is its credential).
 * An internal page gets NO picture: serving it to Teams would need an image URL that works without a Folio session,
 * and unfurls add no such endpoint. A restricted card never has one.
 */
export async function unfurlImageUrl(card: ChatCardResult, target: FolioTarget, base: string): Promise<string | undefined> {
  if (card.status !== 'ok' || card.limited || !card.pageId) return undefined;
  if (target.type !== 'share' && target.type !== 'public') return undefined;
  try {
    const page = await getEntry(card.pageId);
    if (!page) return undefined;
    const url = target.type === 'share'
      ? shareCover(page.cover, page, base, target.token) ?? generatedPreviewUrl(base, page, target.token)
      : generatedPreviewUrl(base, page);
    return url?.startsWith('https://') ? url : undefined;
  } catch {
    return undefined; // a card without a picture is still a card
  }
}

const NO_CACHE = { actions: [{ type: 'setCachePolicy', value: JSON.stringify({ type: 'no-cache' }) }] };

export function resultResponse(card: ChatCardResult, editorUrl?: string, image?: string): Record<string, unknown> {
  const content = teamsCard(card, image);
  if (editorUrl && card.status === 'ok') {
    content.actions = [{ type: 'Action.OpenUrl', title: 'Open in Teams', url: editorUrl }, ...(content.actions as Element[])];
  }
  return {
    composeExtension: {
      type: 'result',
      attachmentLayout: 'list',
      attachments: [{ contentType: ADAPTIVE, content, preview: previewCard(card, image) }],
      suggestedActions: NO_CACHE,
    },
  };
}

const EMPTY_RESULT = { composeExtension: { type: 'result', attachmentLayout: 'list', attachments: [] } };

export function teamsConnectUrl(base: string, ticket: string): string {
  return `${base}/api/integrations/teams/connect?ticket=${encodeURIComponent(ticket)}`;
}

function authResponse(signInUrl: string): Record<string, unknown> {
  return { composeExtension: { type: 'auth', suggestedActions: { actions: [{ type: 'openUrl', value: signInUrl, title: CONNECT_FOLIO }] } } };
}

function preAuthResponse(card: ChatCardResult): Record<string, unknown> {
  return { composeExtension: { type: 'auth', attachmentLayout: 'list', attachments: [{ contentType: ADAPTIVE, content: teamsCard(card) }] } };
}

// ---------------------------------------------------------------------------
// Activities
// ---------------------------------------------------------------------------

export interface TeamsActivity {
  type?: string;
  name?: string;
  channelId?: string;
  serviceUrl?: string;
  from?: { id?: string; name?: string; aadObjectId?: string };
  conversation?: { tenantId?: string };
  channelData?: { tenant?: { id?: string } };
  value?: { url?: unknown; state?: unknown; commandId?: unknown; data?: unknown };
}

function tenantOf(activity: TeamsActivity): string | undefined {
  return activity.channelData?.tenant?.id ?? activity.conversation?.tenantId;
}

function allowedLinkTenant(activity: TeamsActivity, tenantId: string): boolean {
  if (activity.name !== 'composeExtension/anonymousQueryLink' || activity.channelId !== 'msteams') {
    return tenantOf(activity) === tenantId;
  }
  // Teams replaces the tenant ID with "redacted" on zero-install invokes. These invokes
  // render without a viewer and can never link a Folio account. Reject an explicit foreign
  // tenant even if the other field is redacted.
  const ids = [activity.channelData?.tenant?.id, activity.conversation?.tenantId].filter((id) => id != null);
  return ids.length > 0 && ids.every((id) => typeof id === 'string' && (id === tenantId || id.trim() === 'redacted'));
}

export interface TeamsReply {
  status: number;
  body: Record<string, unknown>;
}

function submittedPageId(data: unknown): string | undefined {
  if (typeof data === 'string' && data.length < 1024) {
    try { data = JSON.parse(data); } catch { return undefined; }
  }
  if (!data || typeof data !== 'object' || !('pageId' in data)) return undefined;
  return typeof data.pageId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(data.pageId) ? data.pageId : undefined;
}

async function handleComposerAction(activity: TeamsActivity, base: string, cfg: TeamsConfig): Promise<TeamsReply> {
  const command = teamsComposerCommands.find(({ id }) => id === activity.value?.commandId);
  if (!cfg.ssoAppId || !command || activity.channelId !== 'msteams') return { status: 404, body: {} };
  if (activity.name === 'composeExtension/fetchTask') {
    const params = new URLSearchParams({ kind: command.kind, app: cfg.appId });
    if (cfg.catalogAppId) params.set('catalog', cfg.catalogAppId);
    const url = `${base}/teams/compose?${params}`;
    return { status: 200, body: { task: { type: 'continue', value: { title: command.title, url, width: 'large', height: 'large' } } } };
  }

  const pageId = submittedPageId(activity.value?.data);
  const oid = activity.from?.aadObjectId;
  if (!pageId || typeof oid !== 'string' || !oid) return { status: 400, body: {} };
  const user = await mapTeamsUser({ tenantId: cfg.tenantId, oid, name: null });
  if (!user) return { status: 403, body: {} };
  const page = await getEntry(pageId);
  if (!page || page.kind !== command.kind) return { status: 404, body: {} };
  const url = `${base}/s/${encodeURIComponent(page.space)}/p/${encodeURIComponent(page.id)}`;
  const target = await classifyFolioUrl(url, base);
  const card = target && await buildCardForTarget(url, target, user);
  if (!card || card.status !== 'ok') return { status: 404, body: {} };
  const tab = `${base}/teams/tab?${new URLSearchParams({ space: page.space, page: page.id })}`;
  const params = new URLSearchParams({ url: tab, title: 'Folio', height: 'large', width: 'large' });
  const editorUrl = cfg.catalogAppId ? `https://teams.microsoft.com/l/task/${encodeURIComponent(cfg.catalogAppId)}?${params}` : undefined;
  const image = card.limited ? undefined : await teamsCardImageUrl(page, user, base);
  return { status: 200, body: resultResponse(card, editorUrl, image) };
}

/** The HTTP answer to one already-authenticated activity. */
export async function handleTeamsActivity(activity: TeamsActivity, base: string, cfg: TeamsConfig = teamsConfig()!): Promise<TeamsReply> {
  if (activity.type !== 'invoke') return { status: 200, body: {} };
  if (!allowedLinkTenant(activity, cfg.tenantId)) return { status: 403, body: { error: 'tenant not allowed' } };
  if (activity.name === 'composeExtension/fetchTask' || activity.name === 'composeExtension/submitAction') {
    return handleComposerAction(activity, base, cfg);
  }
  const url = typeof activity.value?.url === 'string' ? activity.value.url : '';
  if (activity.name !== 'composeExtension/queryLink' && activity.name !== 'composeExtension/anonymousQueryLink') return { status: 200, body: {} };
  const target = url ? await classifyFolioUrl(url, base) : undefined;
  if (!target) return { status: 200, body: EMPTY_RESULT };

  if (activity.name === 'composeExtension/anonymousQueryLink') {
    const card = await buildCardForTarget(url, target, null);
    return { status: 200, body: card.status === 'signin' ? preAuthResponse(card) : resultResponse(card, undefined, await unfurlImageUrl(card, target, base)) };
  }

  const aad = activity.from?.aadObjectId;
  const tenantId = tenantOf(activity)!;
  let viewer = null;
  if (aad) {
    const identity = { tenantId, platformUserId: aad, platformUserName: activity.from?.name ?? null };
    const state = activity.value?.state;
    if (typeof state === 'string' && state.length > 0 && state.length <= 200) await completeTeamsLink(state, identity);
    viewer = await resolveLinkedUser('teams', tenantId, aad);
  }
  const card: ChatCardResult = await buildCardForTarget(url, target, viewer);
  if (card.status === 'signin') {
    if (!aad) return { status: 200, body: resultResponse(card) };
    const ticket = signTicket({ tenantId, platformUserId: aad, platformUserName: activity.from?.name ?? null });
    return { status: 200, body: authResponse(teamsConnectUrl(base, ticket)) };
  }
  return { status: 200, body: resultResponse(card, undefined, await unfurlImageUrl(card, target, base)) };
}

