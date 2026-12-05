/**
 * Teams tab single sign-on. TeamsJS `authentication.getAuthToken()` gives the tab an Entra access
 * token for this app (audience `api://<host>/<appId>`, scope `access_as_user`). This module only
 * VALIDATES it and maps it to a Folio user; the HTTP route and the session cookie are in
 * teamsSsoRoutes.ts.
 *
 * Checks: RS256 signature against the tenant's JWKS (cached), issuer (v2 or v1 of THIS tenant),
 * `tid` = FOLIO_TEAMS_TENANT_ID, audience (`api://<host>/<appId>` or the bare app id), exp / nbf
 * with a small skew, `access_as_user` in `scp`, and a Microsoft Teams / 365 client in `azp` / `appid`.
 *
 * Mapping (never by email): (a) the Teams account link made through the link-preview flow
 * (chat_links, platform_user_id = the Entra object id), (b) an external identity of an enabled
 * OIDC/SAML provider whose issuer is this tenant's Entra issuer and whose subject is the `oid`.
 * (An Entra OIDC `sub` is pairwise per application; (b) matches only when the provider's claim
 * mapping takes the subject from `oid`, or the identity was made so.)
 */
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from 'jose';
import type { User } from '../../../shared/contracts.js';
import * as authStore from '../../auth/store.js';
import { queryOne } from '../../db/pool.js';
import type { TeamsConfig } from './config.js';
import { chatFetch } from './http.js';
import { resolveLinkedUser } from './links.js';

export const TEAMS_SSO_SCOPE = 'access_as_user';
/**
 * The Microsoft-owned client applications allowed to request a token for a tab (Teams SSO docs,
 * "Add authorized client IDs"): Teams desktop/mobile, Teams web, Microsoft 365 web / desktop /
 * mobile, Outlook web / mobile. The token's `azp` (v2) or `appid` (v1) must be one of them, so a
 * token an arbitrary app obtained for our API is refused.
 */
export const TEAMS_AUTHORIZED_CLIENT_IDS: readonly string[] = [
  '1fec8e78-bce4-4aaf-ab1b-5451cc387264',
  '5e3ce6c0-2b1f-4285-8d4b-75ee78787346',
  '4765445b-32c6-49b0-83e6-1d93765276ca',
  '0ec893e0-5785-4de6-99da-4ed124e5296c',
  'd3590ed6-52b3-4102-aeff-aad2292ab01c',
  'bc59ab01-8403-45c6-8796-ac3ef710b3e3',
  '27922004-5251-4030-b22d-91ecd9a37ea4',
];
const KEY_CACHE_MS = 12 * 60 * 60 * 1000;
const KEY_REFETCH_MIN_MS = 5 * 60 * 1000;
const CLOCK_TOLERANCE_SECONDS = 60;

export const entraKeysUrl = (tenantId: string): string => `https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`;
export const entraIssuerV2 = (tenantId: string): string => `https://login.microsoftonline.com/${tenantId}/v2.0`;
export const entraIssuerV1 = (tenantId: string): string => `https://sts.windows.net/${tenantId}/`;
/** The Application ID URI the Entra app must expose. `host` is the instance's host (with a port, if any). */
export const ssoAudience = (host: string, appId: string): string => `api://${host}/${appId}`;

type Jwk = JWK & { kid?: string };
const caches = new Map<string, { keys: Jwk[]; fetchedAt: number }>();
const lastFetch = new Map<string, number>();

async function fetchKeys(tenantId: string): Promise<Jwk[]> {
  lastFetch.set(tenantId, Date.now());
  const res = await chatFetch(entraKeysUrl(tenantId));
  const json = (await res.json()) as { keys?: unknown };
  if (!res.ok || !Array.isArray(json.keys)) throw new Error('entra jwks unavailable');
  const keys = json.keys as Jwk[];
  caches.set(tenantId, { keys, fetchedAt: Date.now() });
  return keys;
}

async function keyFor(tenantId: string, kid: string): Promise<Jwk | undefined> {
  const cached = caches.get(tenantId);
  const fresh = cached && Date.now() - cached.fetchedAt < KEY_CACHE_MS;
  let keys = fresh ? cached!.keys : await fetchKeys(tenantId);
  let found = keys.find((k) => k.kid === kid);
  if (!found && fresh && Date.now() - (lastFetch.get(tenantId) ?? 0) > KEY_REFETCH_MIN_MS) {
    keys = await fetchKeys(tenantId);
    found = keys.find((k) => k.kid === kid);
  }
  return found;
}

export function __resetTeamsSsoKeysForTests(): void {
  caches.clear();
  lastFetch.clear();
}

export interface TeamsSsoClaims {
  tenantId: string;
  /** Entra object id of the person. */
  oid: string;
  name: string | null;
}

export type TeamsSsoResult = { ok: true; claims: TeamsSsoClaims } | { ok: false; reason: string };

export async function verifyTeamsSsoToken(token: unknown, cfg: TeamsConfig, host: string, now = new Date()): Promise<TeamsSsoResult> {
  if (typeof token !== 'string' || token.length === 0 || token.length > 8192) return { ok: false, reason: 'missing token' };
  let kid: string | undefined;
  try {
    const header = decodeProtectedHeader(token);
    if (header.alg !== 'RS256') return { ok: false, reason: 'unexpected alg' };
    kid = header.kid;
  } catch {
    return { ok: false, reason: 'malformed token' };
  }
  if (!kid) return { ok: false, reason: 'no key id' };
  let jwk: Jwk | undefined;
  try {
    jwk = await keyFor(cfg.tenantId, kid);
  } catch {
    return { ok: false, reason: 'signing keys unavailable' };
  }
  if (!jwk) return { ok: false, reason: 'unknown signing key' };
  try {
    const key = await importJWK({ ...jwk, alg: 'RS256' }, 'RS256');
    const { payload } = await jwtVerify(token, key, {
      issuer: [entraIssuerV2(cfg.tenantId), entraIssuerV1(cfg.tenantId)],
      audience: [ssoAudience(host, cfg.appId), cfg.appId],
      algorithms: ['RS256'],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      currentDate: now,
    });
    if (payload.tid !== cfg.tenantId) return { ok: false, reason: 'wrong tenant' };
    const client = typeof payload.azp === 'string' ? payload.azp : typeof payload.appid === 'string' ? payload.appid : '';
    if (!TEAMS_AUTHORIZED_CLIENT_IDS.includes(client.toLowerCase())) return { ok: false, reason: 'unauthorized client' };
    const scopes = typeof payload.scp === 'string' ? payload.scp.split(' ') : [];
    if (!scopes.includes(TEAMS_SSO_SCOPE)) return { ok: false, reason: 'missing scope' };
    if (typeof payload.oid !== 'string' || payload.oid.length === 0) return { ok: false, reason: 'no object id' };
    return { ok: true, claims: { tenantId: cfg.tenantId, oid: payload.oid, name: typeof payload.name === 'string' ? payload.name.slice(0, 200) : null } };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.name : 'invalid token' };
  }
}

export type EntraIdTokenResult = { ok: true; oid: string; name: string | null } | { ok: false; reason: string };

/**
 * Validates the OpenID Connect ID token of the Microsoft sign-in that binds a Teams link to the
 * real person (connect.ts): signature against the tenant's JWKS, v2 issuer of THIS tenant, audience
 * = the Teams app id, `tid`, the attempt's `nonce`, exp. Returns the object id (`oid`) of whoever
 * actually signed in.
 */
export async function verifyEntraIdToken(idToken: unknown, cfg: { appId: string; tenantId: string }, expectedNonce: string, now = new Date()): Promise<EntraIdTokenResult> {
  if (typeof idToken !== 'string' || idToken.length === 0 || idToken.length > 16384) return { ok: false, reason: 'missing token' };
  let kid: string | undefined;
  try {
    const header = decodeProtectedHeader(idToken);
    if (header.alg !== 'RS256') return { ok: false, reason: 'unexpected alg' };
    kid = header.kid;
  } catch {
    return { ok: false, reason: 'malformed token' };
  }
  if (!kid) return { ok: false, reason: 'no key id' };
  let jwk: Jwk | undefined;
  try {
    jwk = await keyFor(cfg.tenantId, kid);
  } catch {
    return { ok: false, reason: 'signing keys unavailable' };
  }
  if (!jwk) return { ok: false, reason: 'unknown signing key' };
  try {
    const key = await importJWK({ ...jwk, alg: 'RS256' }, 'RS256');
    const { payload } = await jwtVerify(idToken, key, {
      issuer: entraIssuerV2(cfg.tenantId),
      audience: cfg.appId,
      algorithms: ['RS256'],
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      currentDate: now,
    });
    if (payload.tid !== cfg.tenantId) return { ok: false, reason: 'wrong tenant' };
    if (payload.nonce !== expectedNonce) return { ok: false, reason: 'wrong nonce' };
    if (typeof payload.oid !== 'string' || payload.oid.length === 0) return { ok: false, reason: 'no object id' };
    return { ok: true, oid: payload.oid, name: typeof payload.name === 'string' ? payload.name.slice(0, 200) : null };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.name : 'invalid token' };
  }
}

/** (b): an external identity of an enabled provider at this tenant's Entra issuer whose subject is the object id. */
async function userFromProviderIdentity(tenantId: string, oid: string): Promise<User | null> {
  const row = await queryOne<{ user_id: string }>(
    `SELECT i.user_id FROM user_identities i JOIN auth_providers p ON p.id = i.provider_id
      WHERE p.enabled AND i.issuer = ANY($1::text[]) AND i.subject = $2
      LIMIT 1`,
    [[entraIssuerV2(tenantId), entraIssuerV1(tenantId)], oid],
  );
  if (!row) return null;
  const user = await authStore.findUserById(row.user_id);
  return user && !user.disabled && !user.isSystem ? user : null;
}

/** The Folio user for validated claims, or null (the tab then asks the person to connect their account). */
export async function mapTeamsUser(claims: TeamsSsoClaims): Promise<User | null> {
  const linked = await resolveLinkedUser('teams', claims.tenantId, claims.oid);
  if (linked && !linked.isSystem) return linked;
  return userFromProviderIdentity(claims.tenantId, claims.oid);
}
