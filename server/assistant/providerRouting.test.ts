/** Route resolution with every store mocked: no database and no provider call. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  personalKeysAllowed: true,
  cursorPersonal: false,
  cursorSpace: false,
  cursorInstance: false,
  runtime: true,
  spaceAdmin: false,
  rows: [] as Array<{ scope: 'user' | 'space' | 'instance'; provider: string; label: string | null; config?: { baseUrl: string; models: string[] } }>,
}));

vi.mock('../auth/session.js', () => ({ canAdministerSpace: vi.fn(async () => state.spaceAdmin) }));
vi.mock('./cursorRuntime.js', () => ({ cursorRuntimeAvailable: () => state.runtime }));
vi.mock('./store.js', () => ({
  getSettings: vi.fn(async (userId: string) => ({ userId, cursorKeyName: 'cursor-personal', cursorEmail: null, modelId: 'auto', hasKey: state.cursorPersonal })),
  getDecryptedCursorKey: vi.fn(async () => 'cursor-personal-secret'),
}));
vi.mock('./sharedKeys.js', () => ({
  getPersonalKeysAllowed: vi.fn(async () => state.personalKeysAllowed),
  getSpaceKeyInfo: vi.fn(async () => ({ configured: state.cursorSpace, apiKeyName: 'cursor-space' })),
  getInstanceKeyInfo: vi.fn(async () => ({ configured: state.cursorInstance, apiKeyName: 'cursor-instance' })),
  getDecryptedSpaceKey: vi.fn(async () => ({ apiKey: 'cursor-space-secret' })),
  getDecryptedInstanceKey: vi.fn(async () => ({ apiKey: 'cursor-instance-secret' })),
}));
vi.mock('./providerCredentials.js', () => ({
  listApplicableCredentials: vi.fn(async () => state.rows),
  getDecryptedProviderSecret: vi.fn(async (provider: string, target: { scope: string }) => `${provider}-${target.scope}-secret`),
}));

const { planAssistantRoute, resolveAssistantRoute, resolvePublicAssistantRoute, describeAssistantProviders } = await import('./providerRouting.js');
const { providerHarnessTier } = await import('./runtime/tier.js');

const user = { id: 'user-1' };
const ANTHROPIC = 'anthropic:claude-sonnet-5-5';

beforeEach(() => {
  Object.assign(state, { personalKeysAllowed: true, cursorPersonal: false, cursorSpace: false, cursorInstance: false, runtime: true, spaceAdmin: false, rows: [] });
  vi.stubEnv('CURSOR_API_KEY', '');
  vi.stubEnv('ANTHROPIC_API_KEY', '');
  vi.stubEnv('MINIMAX_API_KEY', '');
  // MiniMax and Codex are off unless an operator turns them on; these tests are about the routing when they are.
  vi.stubEnv('FOLIO_MINIMAX_ENABLED', '1');
  vi.stubEnv('FOLIO_CODEX_ENABLED', '1');
});
afterEach(() => vi.unstubAllEnvs());

describe('resolveAssistantRoute', () => {
  it('walks personal -> space -> instance -> environment', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'env-secret');
    expect(await resolveAssistantRoute(user, 's1', ANTHROPIC)).toMatchObject({ provider: 'anthropic', modelId: 'claude-sonnet-5-5', secret: 'env-secret', source: 'environment' });
    state.rows.push({ scope: 'instance', provider: 'anthropic', label: 'i' });
    expect(await resolveAssistantRoute(user, 's1', ANTHROPIC)).toMatchObject({ secret: 'anthropic-instance-secret', source: 'instance', keyName: 'i' });
    state.rows.push({ scope: 'space', provider: 'anthropic', label: 's' });
    expect(await resolveAssistantRoute(user, 's1', ANTHROPIC)).toMatchObject({ secret: 'anthropic-space-secret', source: 'space' });
    state.rows.push({ scope: 'user', provider: 'anthropic', label: 'p' });
    expect(await resolveAssistantRoute(user, 's1', ANTHROPIC)).toMatchObject({ secret: 'anthropic-user-secret', source: 'personal' });
    state.personalKeysAllowed = false;
    expect(await resolveAssistantRoute(user, 's1', ANTHROPIC)).toMatchObject({ source: 'space' });
  });

  it('uses the credential of a concrete model and nothing else', async () => {
    state.cursorInstance = true;
    state.rows.push({ scope: 'instance', provider: 'anthropic', label: null });
    expect(await resolveAssistantRoute(user, null, 'composer-2')).toMatchObject({ provider: 'cursor', modelId: 'composer-2', secret: 'cursor-instance-secret' });
  });

  it('a signed-in run on a provider model whose credential is gone resolves like auto', async () => {
    state.rows.push({ scope: 'instance', provider: 'anthropic', label: null });
    expect(await resolveAssistantRoute(user, null, 'minimax:MiniMax-M3')).toMatchObject({ provider: 'anthropic', modelId: 'claude-opus-5-5' });
    // On Cursor the fallback never carries a provider-prefixed model.
    state.cursorInstance = true;
    expect(await resolveAssistantRoute(user, null, 'minimax:MiniMax-M3')).toMatchObject({ provider: 'cursor', modelId: 'auto' });
    state.cursorInstance = false;
    state.rows.length = 0;
    expect(await resolveAssistantRoute(user, null, 'minimax:MiniMax-M3')).toBeNull();
  });

  it('auto prefers Cursor, then Anthropic, then MiniMax, with their default models', async () => {
    state.cursorInstance = true;
    state.rows.push({ scope: 'instance', provider: 'minimax', label: null }, { scope: 'instance', provider: 'anthropic', label: null });
    expect(await resolveAssistantRoute(user, null, 'auto')).toMatchObject({ provider: 'cursor', modelId: 'auto' });
    state.cursorInstance = false;
    expect(await resolveAssistantRoute(user, null, 'auto')).toMatchObject({ provider: 'anthropic', modelId: 'claude-opus-5-5' });
    state.rows = [{ scope: 'instance', provider: 'minimax', label: null }];
    expect(await resolveAssistantRoute(user, null, 'auto')).toMatchObject({ provider: 'minimax', modelId: 'MiniMax-M3' });
    state.rows = [];
    expect(await resolveAssistantRoute(user, null, 'auto')).toBeNull();
  });

  it('skips Cursor under auto on a server without its runtime', async () => {
    state.runtime = false;
    state.cursorInstance = true;
    state.rows.push({ scope: 'instance', provider: 'anthropic', label: null });
    expect(await resolveAssistantRoute(user, null, 'auto')).toMatchObject({ provider: 'anthropic' });
    state.rows = [];
    expect(await resolveAssistantRoute(user, null, 'auto')).toMatchObject({ provider: 'cursor' });
  });

  it('keeps Codex personal: never from another level, never when personal keys are off', async () => {
    state.rows.push({ scope: 'instance', provider: 'codex', label: null });
    expect(await resolveAssistantRoute(user, null, 'codex:default')).toBeNull();
    state.rows.push({ scope: 'user', provider: 'codex', label: null });
    expect(await resolveAssistantRoute(user, null, 'codex:default')).toMatchObject({ provider: 'codex', source: 'personal' });
    state.personalKeysAllowed = false;
    expect(await resolveAssistantRoute(user, null, 'codex:default')).toBeNull();
  });
});

describe('openai (OpenAI-compatible)', () => {
  const config = { baseUrl: 'https://llm.example.com/v1', models: ['llama3:8b', 'qwen2.5'] };

  beforeEach(() => {
    vi.stubEnv('OPENAI_COMPAT_BASE_URL', '');
    vi.stubEnv('OPENAI_COMPAT_MODELS', '');
    vi.stubEnv('OPENAI_COMPAT_API_KEY', '');
  });

  it('routes a model of the credential and carries its base URL and scope', async () => {
    state.rows.push({ scope: 'space', provider: 'openai', label: 'srv', config });
    expect(await resolveAssistantRoute(user, 's1', 'openai:llama3:8b')).toMatchObject({
      provider: 'openai', modelId: 'llama3:8b', baseUrl: 'https://llm.example.com/v1', scope: 'space', source: 'space', secret: 'openai-space-secret',
    });
  });

  it('a model that is not on the credential list is no route and falls back like auto', async () => {
    state.rows.push({ scope: 'instance', provider: 'openai', label: null, config });
    expect(await resolveAssistantRoute(user, null, 'openai:unknown')).toMatchObject({ provider: 'openai', modelId: 'llama3:8b' });
    expect((await planAssistantRoute(user.id, null, 'openai:unknown', { strict: true }))).toBeNull();
  });

  it('auto reaches it after Anthropic and MiniMax with the first listed model, and a public site too', async () => {
    state.rows.push({ scope: 'instance', provider: 'openai', label: null, config });
    expect(await resolveAssistantRoute(user, null, 'auto')).toMatchObject({ provider: 'openai', modelId: 'llama3:8b' });
    expect(await resolvePublicAssistantRoute(user, 's1', 'auto')).toMatchObject({ provider: 'openai', scope: 'instance' });
    state.rows.push({ scope: 'instance', provider: 'minimax', label: null });
    expect(await resolveAssistantRoute(user, null, 'auto')).toMatchObject({ provider: 'minimax' });
  });

  it('a row without a config is not a credential', async () => {
    state.rows.push({ scope: 'instance', provider: 'openai', label: null });
    expect(await resolveAssistantRoute(user, null, 'auto')).toBeNull();
  });

  it('the environment credential works with an empty key and is operator-trusted', async () => {
    vi.stubEnv('OPENAI_COMPAT_BASE_URL', 'http://localhost:11434/v1/');
    vi.stubEnv('OPENAI_COMPAT_MODELS', 'llama3.1:8b, qwen2.5');
    expect(await resolveAssistantRoute(user, null, 'openai:qwen2.5')).toMatchObject({
      provider: 'openai', modelId: 'qwen2.5', secret: '', source: 'environment', scope: 'environment', baseUrl: 'http://localhost:11434/v1',
    });
  });
});

describe('openai connection URL exposure and env validation', () => {
  const config = { baseUrl: 'https://llm.example.com/acct-123/v1', models: ['m1'] };
  const cursor = { source: 'none' as const, apiKeyName: null, personalKeysAllowed: true };
  const member = { id: 'user-1', isAdmin: false } as never;
  const instanceAdmin = { id: 'root', isAdmin: true } as never;
  const openaiStatus = async (viewer: never, space: string | null = 's1') =>
    (await describeAssistantProviders('user-1', space, cursor, viewer)).find((p) => p.id === 'openai')!;

  beforeEach(() => {
    vi.stubEnv('OPENAI_COMPAT_BASE_URL', '');
    vi.stubEnv('OPENAI_COMPAT_MODELS', '');
  });

  it('a plain member sees only the host of a space or instance connection, a space admin the full URL of the space one', async () => {
    state.rows.push({ scope: 'space', provider: 'openai', label: null, config });
    const asMember = await openaiStatus(member);
    expect(asMember).toMatchObject({ connected: true, source: 'space', endpointHost: 'llm.example.com', models: ['m1'] });
    expect(asMember.baseUrl).toBeUndefined();
    state.spaceAdmin = true;
    expect((await openaiStatus(member)).baseUrl).toBe(config.baseUrl);
    state.spaceAdmin = false;
  });

  it('an instance connection: host for everyone, the full URL for an instance admin only; a personal one is always the owner\'s', async () => {
    state.rows.push({ scope: 'instance', provider: 'openai', label: null, config });
    expect((await openaiStatus(member)).baseUrl).toBeUndefined();
    expect((await openaiStatus(instanceAdmin)).baseUrl).toBe(config.baseUrl);
    state.rows.length = 0;
    state.rows.push({ scope: 'user', provider: 'openai', label: null, config });
    expect((await openaiStatus(member)).baseUrl).toBe(config.baseUrl);
  });

  it('the route plan carries the host for the panel', async () => {
    state.rows.push({ scope: 'space', provider: 'openai', label: null, config });
    expect(await planAssistantRoute('user-1', 's1', 'openai:m1')).toMatchObject({ endpointHost: 'llm.example.com' });
  });

  it('the environment base URL is normalised: query and hash stripped, user info or a bad value ignored with a warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubEnv('OPENAI_COMPAT_MODELS', 'm1');
    vi.stubEnv('OPENAI_COMPAT_BASE_URL', 'https://llm.example.com/v1/?token=abc#frag');
    expect(await planAssistantRoute('user-1', null, 'openai:m1')).toMatchObject({ provider: 'openai', baseUrl: 'https://llm.example.com/v1', source: 'environment' });
    vi.stubEnv('OPENAI_COMPAT_BASE_URL', 'https://user:hunter2@llm.example.com/v1');
    expect(await planAssistantRoute('user-1', null, 'openai:m1')).toBeNull();
    vi.stubEnv('OPENAI_COMPAT_BASE_URL', 'not a url');
    expect(await planAssistantRoute('user-1', null, 'openai:m1')).toBeNull();
    expect(warn).toHaveBeenCalled();
    expect(warn.mock.calls.flat().join(' ')).not.toContain('hunter2');
    warn.mockRestore();
  });
});

describe('providerHarnessTier', () => {
  it('marks open-model providers hardened and the rest native', () => {
    expect(['anthropic', 'minimax', 'openai', 'cursor', 'codex'].map((id) => providerHarnessTier(id as never))).toEqual(['native', 'hardened', 'hardened', 'native', 'native']);
  });
});

describe('resolvePublicAssistantRoute', () => {
  it('prefers Cursor when it resolves', async () => {
    state.cursorSpace = true;
    state.rows.push({ scope: 'space', provider: 'anthropic', label: null });
    expect(await resolvePublicAssistantRoute(user, 's1', 'auto')).toMatchObject({ provider: 'cursor', source: 'space', secret: 'cursor-space-secret' });
  });

  it('never uses a personal credential of any provider', async () => {
    state.cursorPersonal = true;
    state.rows.push({ scope: 'user', provider: 'anthropic', label: null }, { scope: 'user', provider: 'minimax', label: null }, { scope: 'user', provider: 'codex', label: null });
    expect(await resolvePublicAssistantRoute(user, 's1', 'auto')).toBeNull();
    expect(await resolvePublicAssistantRoute(user, 's1', ANTHROPIC)).toBeNull();
    expect(await resolvePublicAssistantRoute(user, 's1', 'codex:default')).toBeNull();
    state.rows.push({ scope: 'space', provider: 'minimax', label: null });
    expect(await resolvePublicAssistantRoute(user, 's1', 'auto')).toMatchObject({ provider: 'minimax', source: 'space', secret: 'minimax-space-secret' });
  });

  it('takes the shared Anthropic key before MiniMax, down to the environment', async () => {
    vi.stubEnv('MINIMAX_API_KEY', 'mm-env');
    expect(await resolvePublicAssistantRoute(user, 's1', 'auto')).toMatchObject({ provider: 'minimax', source: 'environment', secret: 'mm-env' });
    state.rows.push({ scope: 'instance', provider: 'anthropic', label: null });
    expect(await resolvePublicAssistantRoute(user, 's1', 'auto')).toMatchObject({ provider: 'anthropic', source: 'instance' });
  });
});

describe('providers switched off', () => {
  beforeEach(() => {
    vi.stubEnv('FOLIO_MINIMAX_ENABLED', '0');
    vi.stubEnv('FOLIO_CODEX_ENABLED', '');
  });

  it('never routes to MiniMax or Codex, from a credential row or an environment key', async () => {
    state.rows.push(
      { scope: 'user', provider: 'codex', label: null },
      { scope: 'user', provider: 'minimax', label: null },
      { scope: 'instance', provider: 'minimax', label: null },
    );
    vi.stubEnv('MINIMAX_API_KEY', 'mm-env');
    expect(await resolveAssistantRoute(user, null, 'auto')).toBeNull();
    expect(await resolveAssistantRoute(user, null, 'codex:default')).toBeNull();
    expect(await resolveAssistantRoute(user, null, 'minimax:MiniMax-M3')).toBeNull();
    expect(await resolvePublicAssistantRoute(user, 's1', 'auto')).toBeNull();
  });

  it('falls back like a model whose credential is gone, to Claude', async () => {
    state.rows.push({ scope: 'user', provider: 'codex', label: null }, { scope: 'instance', provider: 'minimax', label: null }, { scope: 'instance', provider: 'anthropic', label: null });
    expect(await resolveAssistantRoute(user, null, 'codex:default')).toMatchObject({ provider: 'anthropic' });
    expect(await resolveAssistantRoute(user, null, 'auto')).toMatchObject({ provider: 'anthropic' });
    expect(await resolvePublicAssistantRoute(user, 's1', 'auto')).toMatchObject({ provider: 'anthropic' });
  });
});
