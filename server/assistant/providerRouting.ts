/**
 * Which provider, model and credential a run uses. Nothing here is decrypted
 * until a run really needs it (`plan*` and `describe*` only read which levels
 * are configured), so the settings screen keeps working when FOLIO_SECRET is
 * missing or was changed.
 *
 * The order per provider: personal (while the instance policy allows personal
 * keys) -> the current space's key -> the instance key -> the operator's
 * environment variable. Codex is personal only and never reaches a public site.
 * `space` must already be authorized by the caller.
 */
import type { AssistantCredentialProviderId, AssistantKeySource, AssistantProviderId, AssistantProviderStatus, User } from '../../shared/contracts.js';
import * as session from '../auth/session.js';
import * as assistantStore from './store.js';
import type { AssistantSettingsRow } from './store.js';
import { providerEnabled } from './providerFlags.js';
import { codexRuntimeAvailable } from './codexHome.js';
import { cursorRuntimeAvailable } from './cursorRuntime.js';
import { parseAssistantModel, PROVIDER_LABELS, providerDefaultModel } from './models.js';
import { validateBaseUrl, type EndpointScope } from './endpointGuard.js';
import { getDecryptedProviderSecret, listApplicableCredentials, type ApplicableCredential, type OpenAiCredentialConfig, type ProviderCredentialTarget } from './providerCredentials.js';
import type { AssistantRoute } from './runtime/types.js';
import * as sharedKeys from './sharedKeys.js';

type ResolvedKeySource = { source: AssistantKeySource; apiKeyName: string | null; personalKeysAllowed: boolean };

export type AssistantRoutePlan = Omit<AssistantRoute, 'secret'>;

const ENV_KEYS: Partial<Record<AssistantCredentialProviderId, string>> = {
  minimax: 'MINIMAX_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
};
/** The order `auto` tries after Cursor. */
const AUTO_PROVIDER_ORDER: readonly AssistantCredentialProviderId[] = ['anthropic', 'minimax', 'openai', 'codex'];
/** A public site never gets a personal credential, so Codex is not on this list. */
const PUBLIC_PROVIDER_ORDER: readonly AssistantCredentialProviderId[] = ['anthropic', 'minimax', 'openai'];

let envBaseUrlWarned = false;
function warnInvalidEnvBaseUrl(reason: string): void {
  if (envBaseUrlWarned) return;
  envBaseUrlWarned = true;
  console.warn(`OPENAI_COMPAT_BASE_URL is ignored: ${reason}`);
}

/** The host of a base URL, for the panel ("via openrouter.ai"). Never the path or a key. */
export function endpointHostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return '';
  }
}

/**
 * The operator's environment credential. `openai` needs OPENAI_COMPAT_BASE_URL and OPENAI_COMPAT_MODELS (a comma
 * list); its key may be empty. The environment is operator-trusted, so a private base URL is allowed.
 */
function envCredential(provider: AssistantCredentialProviderId): { secret: string; config: OpenAiCredentialConfig | null } | null {
  if (provider === 'openai') {
    const rawBaseUrl = process.env.OPENAI_COMPAT_BASE_URL?.trim();
    const models = (process.env.OPENAI_COMPAT_MODELS ?? '').split(',').map((id) => id.trim()).filter(Boolean);
    if (!rawBaseUrl || models.length === 0) return null;
    let baseUrl: string;
    try {
      // The operator's own address, so a private one is fine ('environment' scope); a user name, a query or a hash is not.
      baseUrl = validateBaseUrl(rawBaseUrl, 'environment');
    } catch (error) {
      warnInvalidEnvBaseUrl(error instanceof Error ? error.message : 'invalid');
      return null;
    }
    return { secret: process.env.OPENAI_COMPAT_API_KEY?.trim() ?? '', config: { baseUrl, models } };
  }
  const name = ENV_KEYS[provider];
  const key = (name && process.env[name]?.trim()) || null;
  return key ? { secret: key, config: null } : null;
}

function envKey(provider: AssistantCredentialProviderId): string | null {
  return envCredential(provider)?.secret ?? null;
}

/**
 * Which level supplies the Cursor key, WITHOUT decrypting anything.
 * `includePersonal: false` skips the personal level whatever the policy says (public sites).
 */
export async function resolveKeySource(
  userId: string,
  space: string | null,
  personal?: AssistantSettingsRow,
  includePersonal = true,
): Promise<ResolvedKeySource> {
  const [personalKeysAllowed, settings] = await Promise.all([sharedKeys.getPersonalKeysAllowed(), personal ?? assistantStore.getSettings(userId)]);
  if (includePersonal && personalKeysAllowed && settings.hasKey) return { source: 'personal', apiKeyName: settings.cursorKeyName, personalKeysAllowed };
  if (space) {
    const spaceKey = await sharedKeys.getSpaceKeyInfo(space);
    if (spaceKey.configured) return { source: 'space', apiKeyName: spaceKey.apiKeyName, personalKeysAllowed };
  }
  const instanceKey = await sharedKeys.getInstanceKeyInfo();
  if (instanceKey.configured) return { source: 'instance', apiKeyName: instanceKey.apiKeyName, personalKeysAllowed };
  if (process.env.CURSOR_API_KEY?.trim()) return { source: 'environment', apiKeyName: null, personalKeysAllowed };
  return { source: 'none', apiKeyName: null, personalKeysAllowed };
}

/** Decrypted Cursor key for a run / a model list / a check. `space` is the already-authorized space the user is working in, or null. */
export async function resolveApiKey(
  userId: string,
  space: string | null,
  includePersonal = true,
): Promise<{ apiKey: string; source: AssistantKeySource; apiKeyName: string | null } | null> {
  const picked = await resolveKeySource(userId, space, undefined, includePersonal);
  let apiKey: string | null = null;
  switch (picked.source) {
    case 'personal':
      apiKey = await assistantStore.getDecryptedCursorKey(userId);
      break;
    case 'space':
      apiKey = (await sharedKeys.getDecryptedSpaceKey(space!))?.apiKey ?? null;
      break;
    case 'instance':
      apiKey = (await sharedKeys.getDecryptedInstanceKey())?.apiKey ?? null;
      break;
    case 'environment':
      apiKey = process.env.CURSOR_API_KEY?.trim() || null;
      break;
    case 'none':
      break;
  }
  return apiKey ? { apiKey, source: picked.source, apiKeyName: picked.apiKeyName } : null;
}

interface PickedCredential {
  source: Exclude<AssistantKeySource, 'none'>;
  keyName: string | null;
  /** `openai` only. */
  config?: OpenAiCredentialConfig;
}

function credentialScope(source: PickedCredential['source']): EndpointScope {
  return source === 'personal' ? 'user' : source === 'space' ? 'space' : source === 'instance' ? 'instance' : 'environment';
}

/** A row without a usable endpoint (an `openai` row whose config is missing) is no credential. */
function usable(row: ApplicableCredential | undefined): ApplicableCredential | undefined {
  return row && (row.provider !== 'openai' || row.config) ? row : undefined;
}

function pickCredential(
  provider: AssistantCredentialProviderId,
  rows: ApplicableCredential[],
  personalAllowed: boolean,
): PickedCredential | null {
  // A provider that is switched off (see providerFlags.ts) has no route, whatever row or environment key exists.
  if (!providerEnabled(provider)) return null;
  const inScope = (scope: ApplicableCredential['scope']): ApplicableCredential | undefined => usable(rows.find((row) => row.provider === provider && row.scope === scope));
  const withConfig = (source: PickedCredential['source'], row: ApplicableCredential): PickedCredential => ({ source, keyName: row.label, ...(row.config ? { config: row.config } : {}) });
  const personal = personalAllowed ? inScope('user') : undefined;
  if (personal) return withConfig('personal', personal);
  if (provider === 'codex') return null;
  const space = inScope('space');
  if (space) return withConfig('space', space);
  const instance = inScope('instance');
  if (instance) return withConfig('instance', instance);
  const env = envCredential(provider);
  return env ? { source: 'environment', keyName: null, ...(env.config ? { config: env.config } : {}) } : null;
}

interface PlanOptions {
  /** A run of an anonymous visitor of a public site: never a personal credential. */
  publicSite?: boolean;
  /**
   * Choosing a model on purpose (the settings screen): a named model whose credential is missing is no route.
   * A run is not strict: a signed-in run whose named model lost its credential resolves like `auto`, so the
   * conversation goes on instead of sticking on a 409.
   */
  strict?: boolean;
}

/** The route for this model preference, without decrypting anything. Null when no credential resolves. */
export async function planAssistantRoute(
  userId: string,
  space: string | null,
  modelPreference: string,
  options: PlanOptions = {},
): Promise<AssistantRoutePlan | null> {
  const publicSite = options.publicSite === true;
  const parsed = parseAssistantModel(modelPreference.trim() || 'auto');
  const [cursor, rows] = await Promise.all([resolveKeySource(userId, space, undefined, !publicSite), listApplicableCredentials(userId, space)]);
  const personalAllowed = !publicSite && cursor.personalKeysAllowed;
  /** `modelId` null: the provider's default (the first of the credential's own list for `openai`). */
  const credentialPlan = (provider: AssistantCredentialProviderId, modelId: string | null): AssistantRoutePlan | null => {
    const credential = pickCredential(provider, rows, personalAllowed);
    if (!credential) return null;
    const { config, ...picked } = credential;
    if (provider === 'openai') {
      // The credential owns its model list: a model that is not on it is no route.
      if (!config || (modelId !== null && !config.models.includes(modelId))) return null;
      return { provider, modelId: modelId ?? config.models[0]!, ...picked, baseUrl: config.baseUrl, endpointHost: endpointHostOf(config.baseUrl), scope: credentialScope(picked.source) };
    }
    return { provider, modelId: modelId ?? providerDefaultModel(provider), ...picked };
  };
  const cursorPlan: AssistantRoutePlan | null = cursor.source === 'none'
    ? null
    : { provider: 'cursor', modelId: parsed.provider === 'cursor' ? parsed.modelId : 'auto', source: cursor.source, keyName: cursor.apiKeyName };

  // The fallback below is the `auto` order for a signed-in run; a public site never reaches a personal credential or Codex (see PUBLIC_PROVIDER_ORDER and publicSite above).
  if (parsed.provider !== 'cursor') {
    const concrete = credentialPlan(parsed.provider, parsed.modelId);
    if (concrete || (options.strict && !publicSite)) return concrete;
  } else if (parsed.modelId !== 'auto' && !publicSite) {
    if (cursorPlan || options.strict) return cursorPlan;
  }

  if (cursorPlan && cursorRuntimeAvailable()) return cursorPlan;
  for (const provider of publicSite ? PUBLIC_PROVIDER_ORDER : AUTO_PROVIDER_ORDER) {
    if (!providerEnabled(provider)) continue;
    // A server without the Codex binary never picks it on its own; a model chosen by name still gets the 503 at run start.
    if (provider === 'codex' && !codexRuntimeAvailable()) continue;
    const plan = credentialPlan(provider, null);
    if (plan) return plan;
  }
  // A Cursor key on a server that cannot run Cursor: the caller answers 503, as before other providers existed.
  return cursorPlan;
}

function credentialTarget(source: AssistantKeySource, userId: string, space: string | null): ProviderCredentialTarget | null {
  if (source === 'personal') return { scope: 'user', userId };
  if (source === 'space' && space) return { scope: 'space', space };
  if (source === 'instance') return { scope: 'instance' };
  return null;
}

async function decryptPlan(plan: AssistantRoutePlan, userId: string, space: string | null, includePersonal: boolean): Promise<string | null> {
  if (plan.provider === 'cursor') return (await resolveApiKey(userId, space, includePersonal))?.apiKey ?? null;
  if (plan.source === 'environment') return envKey(plan.provider);
  const target = credentialTarget(plan.source, userId, space);
  return target ? getDecryptedProviderSecret(plan.provider, target) : null;
}

/** An empty secret is a valid credential for `openai` (a local server without a key) and for nothing else. */
function secretUsable(provider: AssistantProviderId, secret: string | null): secret is string {
  return secret !== null && (secret !== '' || provider === 'openai');
}

/** The route of one run of a signed-in user, with the credential decrypted. */
export async function resolveAssistantRoute(user: { id: string }, space: string | null, modelPreference: string): Promise<AssistantRoute | null> {
  const plan = await planAssistantRoute(user.id, space, modelPreference);
  if (!plan) return null;
  const secret = await decryptPlan(plan, user.id, space, true);
  return secretUsable(plan.provider, secret) ? { ...plan, secret } : null;
}

/** The route of a public-site run: Cursor as before when it resolves, otherwise space -> instance -> environment for Anthropic and then MiniMax. */
export async function resolvePublicAssistantRoute(user: { id: string }, space: string, modelPreference: string): Promise<AssistantRoute | null> {
  const plan = await planAssistantRoute(user.id, space, modelPreference, { publicSite: true });
  if (!plan) return null;
  const secret = await decryptPlan(plan, user.id, space, false);
  return secretUsable(plan.provider, secret) ? { ...plan, secret } : null;
}

/** The saved credential of one provider for a check, with its endpoint for `openai`. */
export async function resolveProviderCredential(
  userId: string,
  space: string | null,
  provider: AssistantCredentialProviderId,
): Promise<{ secret: string; config: OpenAiCredentialConfig | null; scope: EndpointScope } | null> {
  const [personalKeysAllowed, rows] = await Promise.all([sharedKeys.getPersonalKeysAllowed(), listApplicableCredentials(userId, space)]);
  const credential = pickCredential(provider, rows, personalKeysAllowed);
  if (!credential) return null;
  const secret = credential.source === 'environment' ? envKey(provider) : await (async () => {
    const target = credentialTarget(credential.source, userId, space);
    return target ? getDecryptedProviderSecret(provider, target) : null;
  })();
  return secretUsable(provider, secret) ? { secret, config: credential.config ?? null, scope: credentialScope(credential.source) } : null;
}

/** The saved credential of one provider for a check. */
export async function resolveProviderSecret(userId: string, space: string | null, provider: AssistantCredentialProviderId): Promise<string | null> {
  return (await resolveProviderCredential(userId, space, provider))?.secret ?? null;
}

/** One entry per provider for the settings screen. */
export async function describeAssistantProviders(
  userId: string,
  space: string | null,
  cursor: Pick<ResolvedKeySource, 'source' | 'apiKeyName' | 'personalKeysAllowed'>,
  viewer?: User,
): Promise<AssistantProviderStatus[]> {
  const rows = await listApplicableCredentials(userId, space);
  const statuses: AssistantProviderStatus[] = [{
    id: 'cursor',
    label: PROVIDER_LABELS.cursor,
    connected: cursor.source !== 'none',
    source: cursor.source,
    keyName: cursor.apiKeyName,
    shareable: true,
  }];
  for (const provider of AUTO_PROVIDER_ORDER) {
    if (!providerEnabled(provider)) continue;
    const credential = pickCredential(provider, rows, cursor.personalKeysAllowed);
    // The full URL (it can carry a path or an account id) only to whoever manages that level; everyone else sees the host.
    let canSeeUrl = false;
    if (credential?.config && viewer) {
      if (credential.source === 'personal') canSeeUrl = true;
      else if (credential.source === 'space') canSeeUrl = space !== null && (await session.canAdministerSpace(viewer, space));
      else canSeeUrl = viewer.isAdmin === true;
    }
    statuses.push({
      id: provider,
      label: PROVIDER_LABELS[provider],
      connected: credential !== null,
      source: credential?.source ?? 'none',
      keyName: credential?.keyName ?? null,
      shareable: provider !== 'codex',
      ...(provider === 'openai' && credential?.config
        ? { ...(canSeeUrl ? { baseUrl: credential.config.baseUrl } : {}), endpointHost: endpointHostOf(credential.config.baseUrl), models: credential.config.models }
        : {}),
    });
  }
  return statuses;
}
