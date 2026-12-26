/**
 * The environment of the git processes Folio starts (server/cluster/gitExec.ts): this process's own, minus the secrets
 * of Folio. A repository's hooks, filters and helpers inherit it, and none of them needs the database password.
 *
 * Secrets are taken out by name instead of listing what may stay: a hook or a git setting relies on TMPDIR, GNUPGHOME,
 * LANG, a proxy, SSH_AUTH_SOCK, GIT_* or a variable of the operator's own, and Folio cannot know them all. A variable
 * that is not Folio's stays even when it looks like a secret: the operator gave it to the hooks. In exchange every new
 * secret of Folio has to be recognized here; server/gitEnv.test.ts fails on one that is not.
 *
 * Not a sandbox: a hook runs as the same user as Folio.
 */
const FOLIO_SECRETS = new Set([
  'DATABASE_URL',
  'REDIS_URL',
  'PGPASSWORD',
  'POSTGRES_PASSWORD',
  'S3_ACCESS_KEY',
  'S3_SECRET_KEY',
  'GOOGLE_CLIENT_SECRET',
  'GITHUB_CLIENT_SECRET',
  'CURSOR_API_KEY',
  'ANTHROPIC_API_KEY',
  'MINIMAX_API_KEY',
  'OPENAI_COMPAT_API_KEY',
  'SENTRY_DSN',
  'SENTRY_AUTH_TOKEN',
]);
/** The FOLIO_ namespace is Folio's own, so there the look of the name is enough (FOLIO_OIDC_<SLUG>_CLIENT_SECRET has no fixed one). */
const FOLIO_NAMESPACE_SECRET = /^FOLIO_(?:.*_)?(?:SECRET|TOKEN|PASSWORD|KEY|CREDENTIALS?|ACCOUNTS)$/;

export function isFolioSecretEnv(name: string): boolean {
  return FOLIO_SECRETS.has(name) || FOLIO_NAMESPACE_SECRET.test(name);
}

/** `extra` is what one call adds (the askpass wiring, a token for this process alone); it is not filtered. */
export function gitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!isFolioSecretEnv(name)) env[name] = value;
  return { ...env, ...extra };
}
