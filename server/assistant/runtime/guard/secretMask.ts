/**
 * Secrets never go to a hardened model: the key of the run, the server's own
 * secrets (read once from the environment) and anything shaped like a token
 * are replaced before a tool result is handed over.
 */

export const REDACTED = '[redacted]';
const MIN_SECRET_LENGTH = 8;

const TOKEN_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bghp_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[bp]-[A-Za-z0-9-]{10,}/g,
  /\bfolio_pat_[A-Za-z0-9_-]{8,}/g,
];

const SECRET_ENV_NAME = /(^FOLIO_SECRET$|_API_KEY$|_TOKEN$|_SECRET$|_SECRET_KEY$|_PASSWORD$)/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Values of the server's secret environment variables (and the password part of DATABASE_URL) that are long enough to be worth masking. */
export function collectServerSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const found = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    if (SECRET_ENV_NAME.test(name) && value.length >= MIN_SECRET_LENGTH) found.add(value);
    if (name === 'DATABASE_URL') {
      try {
        const password = decodeURIComponent(new URL(value).password);
        if (password.length >= MIN_SECRET_LENGTH) found.add(password);
      } catch {
        // not a URL: nothing to extract
      }
    }
  }
  return [...found];
}

export interface SecretMasker {
  /** The text with every secret replaced, and how many replacements were made. */
  mask(text: string): { text: string; count: number };
}

export function createSecretMasker(secrets: Array<string | null | undefined>): SecretMasker {
  const values = [...new Set(secrets.filter((value): value is string => typeof value === 'string' && value.length >= MIN_SECRET_LENGTH))]
    .sort((a, b) => b.length - a.length);
  const literal = values.length > 0 ? new RegExp(values.map(escapeRegExp).join('|'), 'g') : null;
  return {
    mask(text) {
      let count = 0;
      const replace = (): string => {
        count += 1;
        return REDACTED;
      };
      let out = text;
      if (literal) out = out.replace(literal, replace);
      for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, replace);
      return { text: out, count };
    },
  };
}
