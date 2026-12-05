/**
 * Credentials of the non-Cursor providers (db/migrations/064): one row per
 * scope and provider. Same split as store.ts and sharedKeys.ts: the readers
 * that feed an HTTP response never touch the plaintext, and the decrypted value
 * comes out of getDecryptedProviderSecret only, which feeds the outbound call.
 */
import { providerEnabled } from './providerFlags.js';
import type { AssistantCredentialProviderId, AssistantOpenAiModelsResponse, AssistantProviderKeyInfo, SharedAssistantKeyScope } from '../../shared/contracts.js';
import { listOpenAiModelsBodySchema, saveAssistantProviderKeyBodySchema } from '../../shared/contracts.js';
import { query, queryOne } from '../db/pool.js';
import { assertNotDemo } from '../demo.js';
import { badRequest, conflict, HttpError, notFound } from '../errors.js';
import { decryptSecret, encryptSecret, hasSecretConfigured } from '../secretCrypto.js';
import { parseBody } from '../validate.js';
import { assertAllowedEndpoint, EndpointGuardError, type EndpointScope } from './endpointGuard.js';
import { PROVIDER_LABELS } from './models.js';
import { listOpenAiModels, verifyOpenAiServer, verifyProviderKey, type OpenAiEndpointCheck } from './runtime/index.js';

export type ProviderCredentialTarget = { scope: 'user'; userId: string } | { scope: 'space'; space: string } | { scope: 'instance' };
export type ShareableProviderId = Exclude<AssistantCredentialProviderId, 'codex'>;

/** What an `openai` credential stores next to its secret (db/migrations/067). */
export interface OpenAiCredentialConfig {
  baseUrl: string;
  models: string[];
}

export interface ApplicableCredential {
  scope: 'user' | 'space' | 'instance';
  provider: AssistantCredentialProviderId;
  label: string | null;
  /** `openai` only. */
  config: OpenAiCredentialConfig | null;
}

/** A stored `config` that is not the expected shape counts as missing. */
function readConfig(raw: unknown): OpenAiCredentialConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const { baseUrl, models } = raw as { baseUrl?: unknown; models?: unknown };
  if (typeof baseUrl !== 'string' || !Array.isArray(models)) return null;
  const ids = models.filter((id): id is string => typeof id === 'string' && id.length > 0);
  return ids.length > 0 ? { baseUrl, models: ids } : null;
}

/** `:provider` on a route that takes a provider. Unknown is a 404; Cursor has its own key routes. */
export function parseCredentialProvider(raw: string): AssistantCredentialProviderId {
  // A provider that is switched off (see providerFlags.ts) does not exist for any route.
  if ((raw === 'minimax' || raw === 'anthropic' || raw === 'codex' || raw === 'openai') && providerEnabled(raw)) return raw;
  if (raw === 'cursor') throw badRequest('Cursor keys have their own routes');
  throw notFound('assistant provider');
}

/** `:provider` on a route that takes a key: Codex connects through a login flow and is never shared. */
export function parseKeyProvider(raw: string): ShareableProviderId {
  const provider = parseCredentialProvider(raw);
  if (provider === 'codex') throw badRequest('Codex can only be connected personally, through its login flow');
  return provider;
}

function targetClause(target: ProviderCredentialTarget, firstParam: number): { sql: string; params: unknown[] } {
  switch (target.scope) {
    case 'user':
      return { sql: `scope = 'user' AND user_id = $${firstParam}`, params: [target.userId] };
    case 'space':
      return { sql: `scope = 'space' AND space_slug = $${firstParam}`, params: [target.space] };
    case 'instance':
      return { sql: `scope = 'instance'`, params: [] };
  }
}

/** Every credential that could serve this user in this space, without the secrets. */
export async function listApplicableCredentials(userId: string, space: string | null): Promise<ApplicableCredential[]> {
  const rows = await query<Omit<ApplicableCredential, 'config'> & { config: unknown }>(
    `SELECT scope, provider, label, config FROM assistant_provider_credentials
      WHERE (scope = 'user' AND user_id = $1) OR (scope = 'space' AND space_slug = $2) OR scope = 'instance'`,
    [userId, space],
  );
  return rows.map((row) => ({ ...row, config: row.provider === 'openai' ? readConfig(row.config) : null }));
}

/** The saved endpoint of one credential (`openai`), without the secret. */
export async function getProviderCredentialConfig(provider: AssistantCredentialProviderId, target: ProviderCredentialTarget): Promise<OpenAiCredentialConfig | null> {
  const { sql, params } = targetClause(target, 2);
  const row = await queryOne<{ config: unknown }>(`SELECT config FROM assistant_provider_credentials WHERE provider = $1 AND ${sql}`, [provider, ...params]);
  return readConfig(row?.config);
}

/** Server-side only: feeds the outbound provider call. Never wired to an HTTP response. */
export async function getDecryptedProviderSecret(provider: AssistantCredentialProviderId, target: ProviderCredentialTarget): Promise<string | null> {
  const { sql, params } = targetClause(target, 2);
  const row = await queryOne<{ secret_enc: Buffer }>(`SELECT secret_enc FROM assistant_provider_credentials WHERE provider = $1 AND ${sql}`, [provider, ...params]);
  return row ? decryptSecret(row.secret_enc) : null;
}

/** Throws if FOLIO_SECRET is not set: callers check hasSecretConfigured() first for a clean 409. */
export async function saveProviderCredential(
  provider: AssistantCredentialProviderId,
  target: ProviderCredentialTarget,
  secret: string,
  label: string | null,
  actorId: string,
  config: OpenAiCredentialConfig | null = null,
): Promise<void> {
  const enc = encryptSecret(secret);
  const userId = target.scope === 'user' ? target.userId : null;
  const space = target.scope === 'space' ? target.space : null;
  const conflictTarget = target.scope === 'user' ? `(user_id, provider) WHERE scope = 'user'` : target.scope === 'space' ? `(space_slug, provider) WHERE scope = 'space'` : `(provider) WHERE scope = 'instance'`;
  await query(
    `INSERT INTO assistant_provider_credentials (scope, user_id, space_slug, provider, secret_enc, label, updated_by, config)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     ON CONFLICT ${conflictTarget} DO UPDATE SET secret_enc = EXCLUDED.secret_enc, label = EXCLUDED.label, updated_by = EXCLUDED.updated_by, config = EXCLUDED.config, updated_at = now()`,
    [target.scope, userId, space, provider, enc, label, actorId, config ? JSON.stringify(config) : null],
  );
}

/**
 * Replaces the secret of an EXISTING credential and nothing else (label and owner stay). A credential that was
 * removed in the meantime stays removed: the Codex write-back of a refreshed sign-in must never bring a
 * disconnected account back. Returns whether a row was updated.
 */
export async function updateProviderCredentialSecret(provider: AssistantCredentialProviderId, target: ProviderCredentialTarget, secret: string): Promise<boolean> {
  const enc = encryptSecret(secret);
  const { sql, params } = targetClause(target, 3);
  const rows = await query<{ provider: string }>(
    `UPDATE assistant_provider_credentials SET secret_enc = $2, updated_at = now() WHERE provider = $1 AND ${sql} RETURNING provider`,
    [provider, enc, ...params],
  );
  return rows.length > 0;
}

export async function deleteProviderCredential(provider: AssistantCredentialProviderId, target: ProviderCredentialTarget): Promise<void> {
  const { sql, params } = targetClause(target, 2);
  await query(`DELETE FROM assistant_provider_credentials WHERE provider = $1 AND ${sql}`, [provider, ...params]);
}

/** The body of a shared-key GET or PUT. Never carries the key. */
export async function buildProviderKeyInfo(provider: ShareableProviderId, scope: SharedAssistantKeyScope, space: string | null): Promise<AssistantProviderKeyInfo> {
  const target: ProviderCredentialTarget = scope === 'space' ? { scope: 'space', space: space! } : { scope: 'instance' };
  const { sql, params } = targetClause(target, 2);
  const row = await queryOne<{ label: string | null; updated_at: Date; updated_by: string | null; updated_by_name: string | null; config: unknown }>(
    `SELECT label, config, updated_at, updated_by, (SELECT u.name FROM users u WHERE u.id = c.updated_by) AS updated_by_name
       FROM assistant_provider_credentials c
      WHERE provider = $1 AND ${sql}`,
    [provider, ...params],
  );
  const config = provider === 'openai' ? readConfig(row?.config) : null;
  return {
    provider,
    scope,
    space,
    ...(provider === 'openai' ? { baseUrl: config?.baseUrl ?? null, models: config?.models ?? [] } : {}),
    configured: row !== undefined,
    keyName: row?.label ?? null,
    updatedAt: row ? row.updated_at.toISOString() : null,
    updatedBy: row?.updated_by && row.updated_by_name !== null ? { id: row.updated_by, name: row.updated_by_name } : null,
    encryptionAvailable: hasSecretConfigured(),
  };
}

export interface VerifiedProviderKey {
  apiKey: string;
  label: string | null;
  /** `openai` only. */
  config: OpenAiCredentialConfig | null;
}

/** The scope of the URL policy for a credential saved at this target. */
export function endpointScopeOf(target: ProviderCredentialTarget): EndpointScope {
  return target.scope;
}

/** Turns a refused address into a 400 whose text is safe to show. */
export async function checkEndpointOrThrow(baseUrl: string, scope: EndpointScope): Promise<string> {
  try {
    return await assertAllowedEndpoint(baseUrl, scope);
  } catch (error) {
    if (error instanceof EndpointGuardError) throw badRequest(error.message);
    throw error;
  }
}

/**
 * The checks every provider-key PUT runs before it stores anything; the key itself is never echoed.
 * `target` is where the credential will be saved: its scope decides which base URLs an `openai` credential may use.
 */
export async function verifyProviderKeyBody(provider: ShareableProviderId, body: unknown, target: ProviderCredentialTarget): Promise<VerifiedProviderKey> {
  const scope = endpointScopeOf(target);
  if (!hasSecretConfigured()) throw conflict('FOLIO_SECRET is not configured on this server — API keys cannot be stored securely.');
  const input = parseBody(saveAssistantProviderKeyBodySchema, body);
  if (provider !== 'openai') {
    if (!input.apiKey) throw badRequest('apiKey is required');
    const verdict = await verifyProviderKey(provider, input.apiKey);
    if (verdict === 'rejected') throw badRequest(`${PROVIDER_LABELS[provider]} API key was not accepted`);
    if (verdict === 'unavailable') throw new HttpError(502, `Could not reach ${PROVIDER_LABELS[provider]} to verify the key — try again`);
    return { apiKey: input.apiKey, label: input.label ?? null, config: null };
  }
  if (!input.baseUrl) throw badRequest('baseUrl is required');
  if (!input.models || input.models.length === 0) throw badRequest('models is required');
  const baseUrl = await checkEndpointOrThrow(input.baseUrl, scope);
  const models = [...new Set(input.models)];
  const endpoint: OpenAiEndpointCheck = { baseUrl, scope, model: models[0]! };
  // An absent key keeps the saved one, but only for the same base URL (never an old key to a new host); "" removes it.
  let apiKey = input.apiKey ?? '';
  if (input.apiKey === undefined) {
    const saved = await getProviderCredentialConfig('openai', target);
    if (saved && saved.baseUrl === baseUrl) apiKey = (await getDecryptedProviderSecret('openai', target)) ?? '';
  }
  const result = await verifyOpenAiServer(apiKey, endpoint);
  if (result.verdict === 'refused') throw badRequest(result.message ?? 'This address cannot be used');
  if (result.verdict === 'rejected') throw badRequest(`${PROVIDER_LABELS.openai} API key was not accepted`);
  if (result.verdict === 'model_missing') throw badRequest(result.message ?? 'The model was not found on the server');
  if (result.verdict === 'unavailable') throw new HttpError(502, `Could not reach ${PROVIDER_LABELS.openai} to verify the connection — try again`);
  return { apiKey, label: input.label ?? null, config: { baseUrl, models } };
}

/** The host of a base URL for the audit log: never the path, query or key. */
export function auditHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return '';
  }
}

/**
 * POST .../providers/openai/models: asks the server for its model ids. The request may omit the key to reuse the
 * one saved at the same level, but only for the base URL it was saved with (never to send it somewhere else).
 */
export async function loadOpenAiModels(rawBody: unknown, target: ProviderCredentialTarget): Promise<AssistantOpenAiModelsResponse> {
  assertNotDemo('Loading models');
  const body = parseBody(listOpenAiModelsBodySchema, rawBody);
  const baseUrl = await checkEndpointOrThrow(body.baseUrl, target.scope);
  let apiKey = body.apiKey ?? '';
  if (body.apiKey === undefined) {
    const saved = await getProviderCredentialConfig('openai', target);
    if (saved && saved.baseUrl === baseUrl) apiKey = (await getDecryptedProviderSecret('openai', target)) ?? '';
  }
  try {
    return { models: await listOpenAiModels(apiKey, { baseUrl, scope: target.scope }) };
  } catch (error) {
    throw new HttpError(502, error instanceof Error && error.name !== 'TypeError' ? error.message : 'Could not reach the server to load models');
  }
}

