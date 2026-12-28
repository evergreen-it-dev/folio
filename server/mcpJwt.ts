/**
 * External OIDC / RFC 9068 Bearer JWT authentication for /mcp.
 *
 * Opt-in: active only when FOLIO_MCP_JWT_ISSUER and FOLIO_MCP_JWT_AUDIENCE are both set.
 * Lets an external OAuth 2.1 proxy (e.g. mcp-auth-proxy forwarding an IdP access token)
 * authenticate per-user /mcp requests without sharing a static service PAT or modifying
 * Folio's REST/cookie auth boundary.
 *
 * Security boundaries:
 *   - Works ONLY on /mcp (never wired into session.requireSession / REST API).
 *   - Asymmetric JWS algorithms only (never `none` or symmetric `HS*`).
 *   - Exact `iss` and explicit `aud` validation; `exp` is mandatory.
 *   - Rejects non-access JWT types such as `logout+jwt` / `secevent+jwt`.
 *   - Refuses ID tokens: `typ` must be `at+jwt` / `application/at+jwt`, or a plain `JWT` (or
 *     none) whose payload carries no `nonce` / `at_hash` (RFC 9068 §4 as far as IdPs allow).
 *   - Maps verified claims to an existing, enabled, non-system Folio user via
 *     `user_identities(issuer, subject)` of an enabled OIDC provider; the subject claim
 *     must be immutable (mutable claims such as `email` are refused at startup). The
 *     domain allowlist applies on this path too, as in SSO.
 *   - Optional email fallback (same rules as SSO account linking): `email_verified === true`,
 *     allowlisted domain, an enabled OIDC auth provider for this issuer, and a non-admin account.
 *     The first match LINKS (issuer, sub) to the user in `user_identities` and writes an
 *     `auth.sso_link` audit entry; a later token with the same email but another sub is refused
 *     (`already_linked`). Never creates accounts.
 *   - `scope` / `scp`, when present, must contain a Folio scope (`read` / `write`, optionally
 *     prefixed `folio:` or `mcp:`) and are mapped to the token's scopes; tokens without any
 *     scope claim keep read + write (the gateway's job).
 *   - Valid JWTs whose user is missing/disabled return `forbidden` (403, no
 *     WWW-Authenticate) rather than 401 so upstream proxies / MCP clients do not
 *     enter an OAuth re-authentication loop.
 */
import { createHash } from 'node:crypto';
import { decodeProtectedHeader, importJWK, jwtVerify, type JWK, type JWTPayload } from 'jose';
import type { ApiTokenScope, User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as providers from './auth/providers.js';
import * as session from './auth/session.js';
import { isLoopbackHost } from './oauth/validate.js';
import { isMetadataAddress } from './assistant/endpointGuard.js';
import { createGuardedFetch } from './assistant/guardedFetch.js';
import { HttpError } from './errors.js';
import { recordAudit } from './audit.js';
import type { McpAuthOutcome } from './mcpRoutes.js';

export interface McpJwtConfig {
  issuer: string;
  issuerIsLoopback: boolean;
  audiences: string[];
  jwksUri: string | undefined;
  subjectClaim: string;
  allowedClients: string[];
  emailMatch: boolean;
  allowedDomains: string[];
  allowHttp: boolean;
}

const ALLOWED_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
] as const;
const ALLOWED_ALGORITHMS_SET = new Set<string>(ALLOWED_ALGORITHMS);

// RFC 9068 access-token types.
const ACCESS_TOKEN_TYPS = new Set(['at+jwt', 'application/at+jwt']);
// Generic JWT types (many IdPs omit the RFC 9068 type): accepted only when the payload is not an ID token.
const GENERIC_TYPS = new Set(['jwt', 'application/jwt']);
// Keycloak-style payload `typ` values of tokens that are not access tokens.
const NON_ACCESS_PAYLOAD_TYPS = new Set(['id', 'refresh', 'logout', 'offline']);

// Claims an end user can edit or an admin can reassign: never a stable key for user_identities.
const MUTABLE_SUBJECT_CLAIMS = new Set([
  'email',
  'preferred_username',
  'upn',
  'unique_name',
  'name',
  'given_name',
  'family_name',
  'nickname',
  'username',
  'phone_number',
]);

const MAX_JWT_BYTES = 16 * 1024;
const MAX_SUBJECT_LENGTH = 512;
const MAX_DISCOVERY_BYTES = 64 * 1024;
const MAX_JWKS_BYTES = 256 * 1024;
const MAX_JWKS_KEYS = 64;
const MAX_KIDLESS_ATTEMPTS = 5;
const FETCH_TIMEOUT_MS = 10_000;
const CLOCK_TOLERANCE_SECONDS = 60;
const DISCOVERY_CACHE_MS = 60 * 60 * 1000;
// Short on purpose: a key the IdP removed stays trusted at most this long (an unknown kid refetches sooner).
const JWKS_CACHE_MS = 10 * 60 * 1000;
// If the IdP is unreachable, keys fetched less than this long ago keep verifying (instead of 503 for everyone).
const JWKS_STALE_MAX_MS = 6 * 60 * 60 * 1000;
const JWKS_REFETCH_COOLDOWN_MS = 30 * 1000;
const FAILURE_BACKOFF_MS = 5 * 1000;
const STALE_DISCOVERY_BACKOFF_MS = 60 * 1000;

const BLOCKED_METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata', 'instance-data', 'instance-data.ec2.internal']);

/** A token without any scope claim (the gateway's job) keeps full MCP scopes; Folio RBAC still applies. */
const DEFAULT_MCP_JWT_SCOPES: ApiTokenScope[] = ['read', 'write'];

const ALL_JWT_ENV_KEYS = [
  'FOLIO_MCP_JWT_ISSUER',
  'FOLIO_MCP_JWT_AUDIENCE',
  'FOLIO_MCP_JWT_JWKS_URI',
  'FOLIO_MCP_JWT_SUBJECT_CLAIM',
  'FOLIO_MCP_JWT_ALLOWED_CLIENTS',
  'FOLIO_MCP_JWT_EMAIL_MATCH',
  'FOLIO_MCP_JWT_ALLOWED_DOMAINS',
] as const;

type CachedJwk = JWK & { kid?: string; use?: string; alg?: string; key_ops?: string[] };
type ImportedKey = Awaited<ReturnType<typeof importJWK>>;
type WarnLogger = { warn: (obj: Record<string, unknown>, msg: string) => void };

interface JwksCacheEntry {
  keys: CachedJwk[];
  fetchedAt: number;
  imported: Map<string, ImportedKey>;
}

const discoveryCache = new Map<string, { jwksUri: string; fetchedAt: number }>();
const discoveryFailureUntil = new Map<string, number>();
const inFlightDiscovery = new Map<string, Promise<string>>();

const jwksCache = new Map<string, JwksCacheEntry>();
const lastJwksSuccessAt = new Map<string, number>();
const jwksFailureUntil = new Map<string, number>();
const inFlightJwks = new Map<string, Promise<JwksCacheEntry>>();

// Operator-supplied URLs (and the IdP's discovery document) are fetched with a connect-time address check:
// cloud metadata / link-local addresses are refused whatever the DNS name resolves to, redirects are never followed.
const guardedFetch = createGuardedFetch('environment');
let fetchImpl: typeof fetch = (...args) => guardedFetch(...args);

export function __setMcpJwtFetchForTests(fn: typeof fetch | null): void {
  fetchImpl = fn ?? ((...args) => guardedFetch(...args));
}

export function __resetMcpJwtCacheForTests(): void {
  discoveryCache.clear();
  discoveryFailureUntil.clear();
  inFlightDiscovery.clear();
  jwksCache.clear();
  lastJwksSuccessAt.clear();
  jwksFailureUntil.clear();
  inFlightJwks.clear();
}

function parseStrictBool(raw: string | undefined, name: string): boolean {
  const v = (raw ?? '').trim();
  if (!v) return false;
  if (/^(1|true|yes|on)$/i.test(v)) return true;
  if (isExplicitFalse(v)) return false;
  throw new Error(`${name} must be true or false (got "${v}")`);
}

function isExplicitFalse(raw: string): boolean {
  return /^(0|false|no|off)$/i.test(raw.trim());
}

/** Matches server/auth/oidc.ts's FOLIO_OIDC_ALLOW_HTTP rule. */
function parseAllowHttp(raw: string | undefined): boolean {
  return /^(1|true|yes)$/i.test((raw ?? '').trim());
}

function parseList(raw: string | undefined): string[] {
  return Array.from(
    new Set(
      (raw ?? '')
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function isIpv4LoopbackOrUnspecified(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return parts[0] === 127 || ip === '0.0.0.0';
}

function isLoopbackOrLocalhost(hostname: string): boolean {
  if (isLoopbackHost(hostname)) return true;
  const host = normalizeHost(hostname);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1' || host === '0:0:0:0:0:0:0:0') return true;
  if (isIpv4LoopbackOrUnspecified(host)) return true;
  const dotted = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return isIpv4LoopbackOrUnspecified(dotted[1]!);
  const hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return isIpv4LoopbackOrUnspecified(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return false;
}

function isBlockedMetadataHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  return BLOCKED_METADATA_HOSTS.has(host) || isMetadataAddress(host);
}

function allowHttpFor(url: URL, allowHttp: boolean, allowLoopbackHttp: boolean): boolean {
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  return allowHttp || (allowLoopbackHttp && isLoopbackOrLocalhost(url.hostname));
}

function assertValidEndpointUrl(
  raw: string,
  label: string,
  allowHttp: boolean,
  opts: { allowQuery?: boolean; allowLoopbackHttp?: boolean; forbidLoopback?: boolean; forbidMetadata?: boolean } = {},
): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid URL`);
  }
  if (url.username || url.password) throw new Error(`${label} must not contain credentials`);
  if (url.hash) throw new Error(`${label} must not contain a fragment`);
  if (!opts.allowQuery && url.search) throw new Error(`${label} must not contain a query string`);
  if (opts.forbidMetadata && isBlockedMetadataHost(url.hostname)) {
    throw new Error(`${label} must not point to a cloud metadata or link-local address`);
  }
  if (opts.forbidLoopback && isLoopbackOrLocalhost(url.hostname)) {
    throw new Error(`${label} must not point to a loopback address`);
  }
  if (!allowHttpFor(url, allowHttp, opts.allowLoopbackHttp ?? true)) {
    throw new Error(`${label} must use https (or loopback / FOLIO_OIDC_ALLOW_HTTP=1)`);
  }
  return url;
}

/**
 * Parses and validates FOLIO_MCP_JWT_* from `env`. Returns null when the feature is not
 * configured; throws on partial or invalid configuration so misconfigurations fail fast.
 */
export function parseMcpJwtConfig(env: NodeJS.ProcessEnv = process.env): McpJwtConfig | null {
  const issuer = (env.FOLIO_MCP_JWT_ISSUER ?? '').trim();
  if (!issuer) {
    const stray = ALL_JWT_ENV_KEYS.filter((k) => {
      if (k === 'FOLIO_MCP_JWT_ISSUER') return false;
      const val = (env[k] ?? '').trim();
      if (!val) return false;
      // Allow explicit falsy FOLIO_MCP_JWT_EMAIL_MATCH (e.g. .env.example / Compose defaults) when disabled; still fail on typos.
      if (k === 'FOLIO_MCP_JWT_EMAIL_MATCH' && isExplicitFalse(val)) return false;
      return true;
    });
    if (stray.length > 0) {
      throw new Error(`${stray.join(', ')} set without FOLIO_MCP_JWT_ISSUER`);
    }
    return null;
  }

  const allowHttp = parseAllowHttp(env.FOLIO_OIDC_ALLOW_HTTP);
  const issuerUrl = assertValidEndpointUrl(issuer, 'FOLIO_MCP_JWT_ISSUER', allowHttp);
  const issuerIsLoopback = isLoopbackOrLocalhost(issuerUrl.hostname);

  const audiences = parseList(env.FOLIO_MCP_JWT_AUDIENCE);
  if (audiences.length === 0) {
    throw new Error('FOLIO_MCP_JWT_AUDIENCE is required when FOLIO_MCP_JWT_ISSUER is set');
  }

  const jwksUriRaw = (env.FOLIO_MCP_JWT_JWKS_URI ?? '').trim();
  if (jwksUriRaw) {
    assertValidEndpointUrl(jwksUriRaw, 'FOLIO_MCP_JWT_JWKS_URI', allowHttp, { allowQuery: true, forbidMetadata: true });
  }
  const jwksUri = jwksUriRaw || undefined;

  const subjectClaim = (env.FOLIO_MCP_JWT_SUBJECT_CLAIM ?? '').trim() || 'sub';
  const claimSegments = subjectClaim.toLowerCase().split('.');
  if (MUTABLE_SUBJECT_CLAIMS.has(subjectClaim.toLowerCase()) || MUTABLE_SUBJECT_CLAIMS.has(claimSegments[claimSegments.length - 1]!)) {
    throw new Error(
      `FOLIO_MCP_JWT_SUBJECT_CLAIM must be an immutable identifier such as sub or oid; "${subjectClaim}" can be edited by the user or an admin`,
    );
  }
  const allowedClients = parseList(env.FOLIO_MCP_JWT_ALLOWED_CLIENTS);
  const emailMatch = parseStrictBool(env.FOLIO_MCP_JWT_EMAIL_MATCH, 'FOLIO_MCP_JWT_EMAIL_MATCH');
  const allowedDomains = providers.parseDomainList(env.FOLIO_MCP_JWT_ALLOWED_DOMAINS);

  // Google mints ID tokens with an arbitrary `aud` for any service account: without a client pin anyone could present one.
  if (issuerUrl.origin === providers.GOOGLE_ISSUER && allowedClients.length === 0) {
    throw new Error('FOLIO_MCP_JWT_ALLOWED_CLIENTS is required when FOLIO_MCP_JWT_ISSUER is Google');
  }

  if (emailMatch && allowedDomains.length === 0) {
    throw new Error('FOLIO_MCP_JWT_ALLOWED_DOMAINS is required when FOLIO_MCP_JWT_EMAIL_MATCH is enabled');
  }

  return {
    issuer,
    issuerIsLoopback,
    audiences,
    jwksUri,
    subjectClaim,
    allowedClients,
    emailMatch,
    allowedDomains,
    allowHttp,
  };
}

export function isMcpJwtEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean((env.FOLIO_MCP_JWT_ISSUER ?? '').trim());
}

// ---------------------------------------------------------------------------
// Discovery & JWKS caching
// ---------------------------------------------------------------------------

class JwksUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JwksUnavailableError';
  }
}

async function cancelBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Ignore close errors on already-aborted streams.
  }
}

async function readJsonWithLimit(res: Response, maxBytes: number, label: string): Promise<unknown> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader !== null) {
    const len = Number(lenHeader);
    if (Number.isFinite(len) && len > maxBytes) {
      await cancelBody(res);
      throw new JwksUnavailableError(`${label} response exceeds ${maxBytes} bytes`);
    }
  }
  const reader = res.body?.getReader();
  if (!reader) {
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      throw new JwksUnavailableError(`${label} read failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new JwksUnavailableError(`${label} response exceeds ${maxBytes} bytes`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new JwksUnavailableError(`${label} returned invalid JSON`);
    }
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      let step: Awaited<ReturnType<typeof reader.read>>;
      try {
        step = await reader.read();
      } catch (err) {
        throw new JwksUnavailableError(`${label} stream read failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (step.done) break;
      total += step.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new JwksUnavailableError(`${label} response exceeds ${maxBytes} bytes`);
      }
      chunks.push(step.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  } catch {
    throw new JwksUnavailableError(`${label} returned invalid JSON`);
  }
}

function evictJwksUri(uri: string): void {
  jwksCache.delete(uri);
  lastJwksSuccessAt.delete(uri);
  jwksFailureUntil.delete(uri);
}

async function discoverJwksUri(config: McpJwtConfig, log?: WarnLogger): Promise<string> {
  if (config.jwksUri) return config.jwksUri;

  const now = Date.now();
  const cached = discoveryCache.get(config.issuer);
  if (cached && now - cached.fetchedAt < DISCOVERY_CACHE_MS) return cached.jwksUri;

  const backoffUntil = discoveryFailureUntil.get(config.issuer) ?? 0;
  if (now < backoffUntil) {
    if (cached) return cached.jwksUri;
    throw new JwksUnavailableError('OIDC discovery in failure backoff');
  }

  const pending = inFlightDiscovery.get(config.issuer);
  if (pending) {
    // Stale-while-revalidate: never block live traffic behind an already-running refresh when a validated URI is cached.
    if (cached) return cached.jwksUri;
    return pending;
  }

  const work = (async (): Promise<string> => {
    const discoveryUrl = `${config.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    try {
      let res: Response;
      try {
        res = await fetchImpl(discoveryUrl, {
          redirect: 'error',
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
      } catch (err) {
        throw new JwksUnavailableError(`OIDC discovery failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!res.ok) {
        await cancelBody(res);
        throw new JwksUnavailableError(`OIDC discovery returned HTTP ${res.status}`);
      }
      const doc = (await readJsonWithLimit(res, MAX_DISCOVERY_BYTES, 'OIDC discovery')) as Record<string, unknown> | null;
      if (!doc || typeof doc !== 'object' || doc.issuer !== config.issuer) {
        throw new JwksUnavailableError('OIDC discovery issuer mismatch');
      }
      if (typeof doc.jwks_uri !== 'string' || !doc.jwks_uri.trim()) {
        throw new JwksUnavailableError('OIDC discovery document has no jwks_uri');
      }
      const uri = doc.jwks_uri.trim();
      try {
        // Discovered jwks_uri must never target cloud metadata/link-local or downgrade a remote issuer to loopback (SSRF).
        assertValidEndpointUrl(uri, 'jwks_uri', config.allowHttp, {
          allowQuery: true,
          allowLoopbackHttp: config.issuerIsLoopback,
          forbidLoopback: !config.issuerIsLoopback,
          forbidMetadata: true,
        });
      } catch (err) {
        throw new JwksUnavailableError(err instanceof Error ? err.message : 'invalid jwks_uri');
      }
      if (cached && cached.jwksUri !== uri) evictJwksUri(cached.jwksUri);
      discoveryCache.set(config.issuer, { jwksUri: uri, fetchedAt: Date.now() });
      discoveryFailureUntil.delete(config.issuer);
      return uri;
    } catch (err) {
      discoveryFailureUntil.set(config.issuer, Date.now() + (cached ? STALE_DISCOVERY_BACKOFF_MS : FAILURE_BACKOFF_MS));
      if (cached) {
        log?.warn({ err: err instanceof Error ? err.message : String(err) }, 'mcp jwt: OIDC discovery refresh failed, using cached jwks_uri');
        return cached.jwksUri;
      }
      throw err;
    }
  })();

  inFlightDiscovery.set(config.issuer, work);
  const cleanup = () => {
    if (inFlightDiscovery.get(config.issuer) === work) inFlightDiscovery.delete(config.issuer);
  };
  if (cached) {
    // Stale-while-revalidate: serve cached URI immediately and let the background refresh finish without stalling requests.
    void work.then(cleanup, cleanup);
    return cached.jwksUri;
  }
  try {
    return await work;
  } finally {
    cleanup();
  }
}

function isUsableVerificationJwk(raw: unknown): raw is CachedJwk {
  if (typeof raw !== 'object' || raw === null) return false;
  const k = raw as CachedJwk;
  if (typeof k.kty !== 'string' || k.kty === 'oct') return false;
  if (k.use !== undefined && k.use !== 'sig') return false;
  if (k.key_ops !== undefined && (!Array.isArray(k.key_ops) || !k.key_ops.includes('verify'))) return false;
  return true;
}

async function fetchJwks(jwksUri: string): Promise<JwksCacheEntry> {
  const pending = inFlightJwks.get(jwksUri);
  if (pending) return pending;

  const backoffUntil = jwksFailureUntil.get(jwksUri) ?? 0;
  if (Date.now() < backoffUntil) {
    throw new JwksUnavailableError('JWKS endpoint in failure backoff');
  }

  const work = (async (): Promise<JwksCacheEntry> => {
    try {
      let res: Response;
      try {
        res = await fetchImpl(jwksUri, {
          redirect: 'error',
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
      } catch (err) {
        throw new JwksUnavailableError(`JWKS fetch failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!res.ok) {
        await cancelBody(res);
        throw new JwksUnavailableError(`JWKS endpoint returned HTTP ${res.status}`);
      }
      const doc = (await readJsonWithLimit(res, MAX_JWKS_BYTES, 'JWKS')) as { keys?: unknown } | null;
      if (!doc || typeof doc !== 'object' || !Array.isArray(doc.keys)) {
        throw new JwksUnavailableError('JWKS response has no keys array');
      }
      const keys = doc.keys.filter(isUsableVerificationJwk).slice(0, MAX_JWKS_KEYS);
      // Never overwrite valid cached keys with an empty set during an IdP glitch.
      if (keys.length === 0) {
        throw new JwksUnavailableError('JWKS response contains no usable signing keys');
      }
      const now = Date.now();
      const entry: JwksCacheEntry = { keys, fetchedAt: now, imported: new Map() };
      jwksCache.set(jwksUri, entry);
      lastJwksSuccessAt.set(jwksUri, now);
      jwksFailureUntil.delete(jwksUri);
      return entry;
    } catch (err) {
      jwksFailureUntil.set(jwksUri, Date.now() + FAILURE_BACKOFF_MS);
      throw err;
    }
  })();

  inFlightJwks.set(jwksUri, work);
  try {
    return await work;
  } finally {
    if (inFlightJwks.get(jwksUri) === work) inFlightJwks.delete(jwksUri);
  }
}

function expectedKtyForAlg(alg: string): string | null {
  if (alg.startsWith('RS') || alg.startsWith('PS')) return 'RSA';
  if (alg.startsWith('ES')) return 'EC';
  if (alg === 'EdDSA') return 'OKP';
  return null;
}

function matchingKeys(keys: CachedJwk[], alg: string, kid: string | undefined): CachedJwk[] {
  const kty = expectedKtyForAlg(alg);
  if (!kty) return [];
  const compatible = keys.filter((k) => k.kty === kty && (!k.alg || k.alg === alg));
  if (kid) return compatible.filter((k) => k.kid === kid);
  return compatible.slice(0, MAX_KIDLESS_ATTEMPTS);
}

async function resolveCandidateKeys(
  config: McpJwtConfig,
  alg: string,
  kid: string | undefined,
  log?: WarnLogger,
): Promise<{ entry: JwksCacheEntry; candidates: CachedJwk[] }> {
  const jwksUri = await discoverJwksUri(config, log);
  const cached = jwksCache.get(jwksUri);
  const now = Date.now();
  const fresh = cached !== undefined && now - cached.fetchedAt < JWKS_CACHE_MS;
  let entry: JwksCacheEntry;
  if (fresh) {
    entry = cached;
  } else {
    try {
      entry = await fetchJwks(jwksUri);
    } catch (err) {
      // IdP unreachable: keep verifying with keys fetched recently (bounded) instead of failing every request.
      if (!cached || now - cached.fetchedAt >= JWKS_STALE_MAX_MS) throw err;
      log?.warn({ err: err instanceof Error ? err.message : String(err) }, 'mcp jwt: JWKS refresh failed, using cached keys');
      entry = cached;
    }
  }
  let candidates = matchingKeys(entry.keys, alg, kid);
  // Key rotation: join an in-flight refresh or refetch once past cooldown on an unknown kid.
  if (
    candidates.length === 0 &&
    kid &&
    fresh &&
    (inFlightJwks.has(jwksUri) || now - (lastJwksSuccessAt.get(jwksUri) ?? 0) >= JWKS_REFETCH_COOLDOWN_MS)
  ) {
    entry = await fetchJwks(jwksUri);
    candidates = matchingKeys(entry.keys, alg, kid);
  }
  return { entry, candidates };
}

async function getImportedKey(entry: JwksCacheEntry, jwk: CachedJwk, alg: string): Promise<ImportedKey> {
  const cacheKey = `${alg}:${jwk.kid ?? ''}:${JSON.stringify(jwk)}`;
  let key = entry.imported.get(cacheKey);
  if (!key) {
    key = await importJWK(jwk, alg);
    entry.imported.set(cacheKey, key);
  }
  return key;
}

// ---------------------------------------------------------------------------
// Token verification & user resolution
// ---------------------------------------------------------------------------

/** Literal key first (preserves URL-named claims), then safe own-property dot-path lookup. */
function claimAt(payload: JWTPayload, path: string): unknown {
  if (Object.hasOwn(payload, path)) return payload[path];
  let cur: unknown = payload;
  for (const segment of path.split('.')) {
    if (typeof cur !== 'object' || cur === null || !Object.hasOwn(cur, segment)) return undefined;
    cur = (cur as Record<string, unknown>)[segment];
  }
  return cur;
}

function clientAllowed(payload: JWTPayload, allowedClients: string[]): boolean {
  if (allowedClients.length === 0) return true;
  const hasAzp = payload.azp !== undefined;
  const hasClientId = payload.client_id !== undefined;
  if (!hasAzp && !hasClientId) return false;
  if (hasAzp && (typeof payload.azp !== 'string' || !payload.azp || !allowedClients.includes(payload.azp))) return false;
  if (hasClientId && (typeof payload.client_id !== 'string' || !payload.client_id || !allowedClients.includes(payload.client_id))) return false;
  return true;
}

function extractSubject(payload: JWTPayload, claimName: string): string | null {
  const raw = claimAt(payload, claimName);
  if (typeof raw !== 'string') return null;
  const subject = raw.trim();
  if (!subject || subject.length > MAX_SUBJECT_LENGTH) return null;
  return subject;
}

type UserResolution = { user: User; via: 'identity' | 'email' } | { user: null; reason: string };

/** The SSO domain gate (sso.ts): a non-empty allowlist needs an allowed `email` and, when present, an allowed `hd`. Returns a refusal reason, or null. */
function domainGate(allowedDomains: string[], payload: JWTPayload): string | null {
  if (allowedDomains.length === 0) return null;
  if (typeof payload.email !== 'string' || !payload.email.includes('@')) return 'email_missing';
  if (!providers.domainAllowed({ allowedDomains }, payload.email.trim().toLowerCase())) return 'email_domain_denied';
  if (payload.hd !== undefined && (typeof payload.hd !== 'string' || !allowedDomains.includes(payload.hd.trim().toLowerCase()))) {
    return 'hd_domain_denied';
  }
  return null;
}

async function resolveUser(config: McpJwtConfig, payload: JWTPayload, subject: string): Promise<UserResolution> {
  const identity = await providers.findIdentity(config.issuer, subject);
  if (identity) {
    // Only identities of an enabled OIDC provider count: a SAML provider may share the issuer string (its entity ID) with an OIDC realm.
    const provider = await providers.getProviderById(identity.providerId);
    if (!provider || !provider.enabled || provider.kind !== 'oidc') return { user: null, reason: 'identity_provider_mismatch' };
    // FOLIO_MCP_JWT_ALLOWED_DOMAINS gates this path too. The SSO provider's own allowlist (which gates every SSO sign-in) applies
    // whenever the token carries an email or hd claim; access tokens without them (Entra) pass on the identity linked through SSO.
    const denied =
      domainGate(config.allowedDomains, payload) ??
      (payload.email !== undefined || payload.hd !== undefined ? domainGate(provider.allowedDomains, payload) : null);
    if (denied) return { user: null, reason: denied };
    const user = await authStore.findUserById(identity.userId);
    if (!user || user.disabled || session.isSystemUser(user)) return { user: null, reason: 'identity_inactive' };
    return { user, via: 'identity' };
  }

  if (!config.emailMatch) return { user: null, reason: 'identity_not_found' };
  // OIDC Core §5.1 binds email_verified strictly to the standard `email` claim.
  if (payload.email_verified !== true) return { user: null, reason: 'email_unverified' };
  const denied = domainGate(config.allowedDomains, payload);
  if (denied) return { user: null, reason: denied };
  const email = (payload.email as string).trim().toLowerCase();

  // As in sso.ts: people already linked are found above and keep their access.
  if (providers.isPersonalGoogleAccount(config.issuer, payload.hd, email)) return { user: null, reason: 'hd_missing' };

  // Linking needs the auth_providers row of this issuer (user_identities.provider_id), as in SSO.
  const provider = (await providers.listEnabledProviders()).find((p) => p.kind === 'oidc' && providers.sameIssuer(p.issuer, config.issuer));
  if (!provider) return { user: null, reason: 'no_sso_provider_for_issuer' };
  // As sso.ts links an existing account: only when the provider lists the email's domain (an empty allowlist links nobody by email).
  if (!providers.domainAllowed(provider, email)) return { user: null, reason: 'link_domain' };
  const providerDenied = domainGate(provider.allowedDomains, payload);
  if (providerDenied) return { user: null, reason: providerDenied };

  const stored = await authStore.findStoredUserByEmail(email);
  if (!stored || stored.disabled || session.isSystemUser(stored)) return { user: null, reason: 'email_account_inactive' };
  // An instance admin must be linked through SSO first (an IdP-asserted email never grants admin on its own).
  if (stored.isAdmin) return { user: null, reason: 'admin_requires_sso_link' };
  // sso.ts's already_linked: an account that already owns a subject at this issuer is never matched by email again.
  if (await providers.userHasIdentityForIssuer(stored.id, config.issuer)) return { user: null, reason: 'already_linked' };
  if (await authStore.isEmailUnconfirmed(stored.id)) return { user: null, reason: 'email_unconfirmed' };
  let linked;
  try {
    // Atomic: a concurrent first request with another subject for this email cannot link as well.
    linked = await providers.createFirstIdentityForIssuer({ userId: stored.id, providerId: provider.id, issuer: config.issuer, subject, email });
  } catch (err) {
    // Unique (issuer, subject): the same subject is already linked to an account. Any other error is a server error.
    if (err instanceof HttpError && err.status === 409) return { user: null, reason: 'already_linked' };
    throw err;
  }
  if (!linked) return { user: null, reason: 'already_linked' };
  recordAudit(stored.id, 'auth.sso_link', provider.slug, { email, subject, protocol: 'oidc', via: 'mcp_jwt' });
  const { passwordHash: _passwordHash, ...user } = stored;
  return { user, via: 'email' };
}

/** Maps `scope` (space-separated string) / `scp` (array or string) to Folio scopes. `undefined`: no scope claim at all; `[]`: claim present but no Folio scope. */
function scopesFromPayload(payload: JWTPayload): ApiTokenScope[] | undefined {
  const values: string[] = [];
  let present = false;
  for (const claim of [payload.scope, payload.scp]) {
    if (claim === undefined) continue;
    present = true;
    if (typeof claim === 'string') values.push(...claim.split(/\s+/));
    else if (Array.isArray(claim)) values.push(...claim.filter((v): v is string => typeof v === 'string'));
  }
  if (!present) return undefined;
  const names = new Set(values.map((v) => v.trim().toLowerCase().replace(/^(folio|mcp):/, '')));
  if (names.has('write')) return ['read', 'write'];
  if (names.has('read')) return ['read'];
  return [];
}

/** RFC 9068 §4 as far as IdPs allow: never an ID/refresh/logout token. */
function isAccessTokenPayload(typ: string | undefined, payload: JWTPayload): boolean {
  if (typ !== undefined && ACCESS_TOKEN_TYPS.has(typ)) return true;
  if (payload.nonce !== undefined || payload.at_hash !== undefined) return false;
  if (typeof payload.typ === 'string' && NON_ACCESS_PAYLOAD_TYPS.has(payload.typ.toLowerCase())) return false;
  return true;
}

function stableTokenId(issuer: string, payload: JWTPayload, subject: string): string {
  const azp = typeof payload.azp === 'string' && payload.azp ? payload.azp : '';
  const clientId = typeof payload.client_id === 'string' && payload.client_id ? payload.client_id : '';
  const clientTag = azp || clientId;
  const digest = createHash('sha256').update(`${issuer}\0${clientTag}\0${subject}`).digest('hex').slice(0, 32);
  return `ext:${digest}`;
}

export async function resolveExternalMcpJwt(
  token: string,
  opts: { env?: NodeJS.ProcessEnv; log?: WarnLogger } = {},
): Promise<McpAuthOutcome> {
  let config: McpJwtConfig | null;
  try {
    config = parseMcpJwtConfig(opts.env);
  } catch (err) {
    opts.log?.warn({ err: err instanceof Error ? err.message : String(err) }, 'mcp jwt: invalid configuration');
    return { status: 'unauthenticated' };
  }
  if (!config) return { status: 'unauthenticated' };

  if (!token || token.length > MAX_JWT_BYTES) return { status: 'unauthenticated' };
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) return { status: 'unauthenticated' };

  let alg: string;
  let kid: string | undefined;
  let typ: string | undefined;
  try {
    const header = decodeProtectedHeader(token);
    if (typeof header.alg !== 'string' || !ALLOWED_ALGORITHMS_SET.has(header.alg)) {
      return { status: 'unauthenticated' };
    }
    if (header.typ !== undefined) {
      const lowered = typeof header.typ === 'string' ? header.typ.toLowerCase() : '';
      if (!ACCESS_TOKEN_TYPS.has(lowered) && !GENERIC_TYPS.has(lowered)) return { status: 'unauthenticated' };
      typ = lowered;
    }
    if (header.kid !== undefined && (typeof header.kid !== 'string' || header.kid.length === 0)) {
      return { status: 'unauthenticated' };
    }
    alg = header.alg;
    kid = header.kid;
  } catch {
    return { status: 'unauthenticated' };
  }

  let resolvedKeys: { entry: JwksCacheEntry; candidates: CachedJwk[] };
  try {
    resolvedKeys = await resolveCandidateKeys(config, alg, kid, opts.log);
  } catch (err) {
    if (err instanceof JwksUnavailableError) {
      opts.log?.warn({ err: err.message }, 'mcp jwt: identity provider unavailable');
      return { status: 'unavailable', message: 'authentication service temporarily unavailable' };
    }
    opts.log?.warn({ err: err instanceof Error ? err.message : String(err) }, 'mcp jwt: unexpected key resolution error');
    return { status: 'unauthenticated' };
  }
  if (resolvedKeys.candidates.length === 0) return { status: 'unauthenticated' };

  let payload: JWTPayload | null = null;
  for (const jwk of resolvedKeys.candidates) {
    let key: ImportedKey;
    try {
      key = await getImportedKey(resolvedKeys.entry, jwk, alg);
    } catch {
      continue;
    }
    try {
      const verified = await jwtVerify(token, key, {
        issuer: config.issuer,
        audience: config.audiences,
        algorithms: [alg],
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        requiredClaims: ['exp'],
      });
      payload = verified.payload;
      break;
    } catch (err) {
      const code = (err as { code?: string }).code;
      // Signature verified but claims failed (exp, iss, aud, nbf): no other key can fix it.
      if (code === 'ERR_JWT_EXPIRED' || code === 'ERR_JWT_CLAIM_VALIDATION_FAILED') {
        return { status: 'unauthenticated' };
      }
    }
  }
  if (!payload) return { status: 'unauthenticated' };

  if (!isAccessTokenPayload(typ, payload)) return { status: 'unauthenticated' };
  if (!clientAllowed(payload, config.allowedClients)) return { status: 'unauthenticated' };

  const subject = extractSubject(payload, config.subjectClaim);
  if (!subject) return { status: 'unauthenticated' };

  const tokenId = stableTokenId(config.issuer, payload, subject);
  const scopes = scopesFromPayload(payload) ?? DEFAULT_MCP_JWT_SCOPES;
  if (scopes.length === 0) {
    opts.log?.warn({ reason: 'no_folio_scope', tokenId }, 'mcp jwt: verified token refused');
    return { status: 'forbidden', message: 'access denied: token carries no Folio scope (read or write)' };
  }
  const resolved = await resolveUser(config, payload, subject);
  if (!resolved.user) {
    opts.log?.warn({ reason: resolved.reason, tokenId }, 'mcp jwt: verified token refused');
    return { status: 'forbidden', message: 'access denied' };
  }

  return {
    status: 'ok',
    auth: {
      user: resolved.user,
      scopes: [...scopes],
      tokenId,
    },
  };
}
