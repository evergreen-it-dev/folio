/**
 * Where git (server/git.ts, server/gitTree.ts) and the repository list (server/gitProviders.ts) may connect.
 *
 * Any signed-in person names the address, so only public ones are allowed; private and loopback ones only for the hosts
 * the operator lists in FOLIO_GIT_PRIVATE_HOSTS, link-local and cloud metadata addresses never. git resolves the name
 * itself, so the checked addresses are handed to it as `http.curloptResolve`: a name that answers differently the second
 * time changes nothing. ssh has no such setting, there the check comes only before the connection.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { assertAllowedAddress, isListedHost } from './assistant/endpointGuard.js';
import { badRequest, type HttpError } from './errors.js';

export function isListedGitHost(url: URL): boolean {
  return isListedHost(url, process.env.FOLIO_GIT_PRIVATE_HOSTS);
}

export function gitHostRefused(host: string, listed: boolean): HttpError {
  return badRequest(
    listed
      ? `"${host}" is a link-local or cloud metadata address and cannot be used`
      : `"${host}" is on a private or local address, or its name cannot be resolved; the server operator can allow it with FOLIO_GIT_PRIVATE_HOSTS`,
  );
}

// Host and port in the plain characters that git, curl, ssh and `new URL` all read the same way.
const HOST = String.raw`(\w(?:[\w.-]*\w)?|\[[0-9a-f:.]+\])`;
const URL_FORM = new RegExp(String.raw`^(https?|ssh)://(?:[^\s\\/?#]*@)?${HOST}(:\d+)?(?:[/?#]|$)`, 'i');
const SCP_FORM = new RegExp(`^git@${HOST}:`, 'i');

/** Throws a 400 for a remote this server must not connect to; otherwise the git settings that keep git on the checked addresses. */
export async function checkGitRemote(repoUrl: string): Promise<Array<readonly [string, string]>> {
  // A local path gets this far in tests only: assertRemoteAllowed (server/git.ts) refuses it everywhere else.
  if (!/^(?:https?:\/\/|ssh:\/\/|git@)/i.test(repoUrl)) return [];
  const [, scheme, urlHost, port = ''] = URL_FORM.exec(repoUrl) ?? [];
  const scpHost = SCP_FORM.exec(repoUrl)?.[1];
  // git decodes %XX in an ssh URL before it looks for the host.
  const sshEscape = scheme?.toLowerCase() === 'ssh' && /^[^/]*\/\/[^/]*%/.test(repoUrl);
  if ((!urlHost && !scpHost) || sshEscape) throw badRequest('invalid repository URL');
  let url: URL;
  try {
    url = new URL(urlHost ? `${scheme}://${urlHost}${port}` : `ssh://${scpHost}`);
  } catch {
    throw badRequest('invalid repository URL');
  }
  const listed = isListedGitHost(url);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map((entry) => entry.address);
  } catch {
    // Listed: git may know the name by other means, a proxy or an alias in the ssh configuration.
    if (listed) return [];
    throw gitHostRefused(host, false);
  }
  try {
    for (const address of addresses) assertAllowedAddress(address, listed ? 'instance' : 'user');
  } catch {
    throw gitHostRefused(host, listed);
  }
  if (isIP(host) || url.protocol === 'ssh:') return [];
  const pinned = addresses.map((address) => (isIP(address) === 6 ? `[${address}]` : address)).join(',');
  return [['http.curloptResolve', `${host}:${url.port || (url.protocol === 'https:' ? 443 : 80)}:${pinned}`]];
}
