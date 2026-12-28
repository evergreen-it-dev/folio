/**
 * Repository URLs may carry credentials in their userinfo (`https://user:token@host/x.git`).
 * Such a URL is never shown to anyone: every output (REST, MCP, audit log, logs, error
 * messages) goes through these helpers. The stored value is not touched here — git uses it as is.
 */

// `scheme://` + authority up to the first `/`; `[^ \t\r\n/]*@` backtracks to the LAST `@` of the
// authority, so a password with an unencoded `@` is still removed whole. Only what git refuses in a URL ends it: a quote
// or a no-break space is part of the password. The bound on the scheme keeps `a.a.a.` from taking quadratic time.
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]{0,30}:\/{2,})([^ \t\r\n/]*)@/gi;

function isSecretUserinfo(scheme: string, userinfo: string): boolean {
  // `ssh://git@host/…` names the login, not a secret; anything with a password part is one.
  if (/^https?:/i.test(scheme)) return true;
  return userinfo.includes(':');
}

/** Removes the userinfo from every `http(s)://user:pass@host` in `text` (a URL or a message containing URLs). */
export function redactUrlUserinfo(text: string): string;
export function redactUrlUserinfo(text: string | null): string | null;
export function redactUrlUserinfo(text: string | null | undefined): string | null | undefined;
export function redactUrlUserinfo(text: string | null | undefined): string | null | undefined {
  if (!text) return text;
  return text.replace(URL_USERINFO_RE, (whole, scheme: string, userinfo: string) => (isSecretUserinfo(scheme, userinfo) ? scheme : whole));
}

/** True when `url` is an http(s) URL with a user/password part, or an ssh URL carrying a password. */
export function hasUrlUserinfo(url: string): boolean {
  const trimmed = url.trim();
  return redactUrlUserinfo(trimmed) !== trimmed;
}
