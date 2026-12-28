/**
 * The one way the Confluence importers (confluenceImport.ts, confluenceWhiteboard.ts) reach the network.
 *
 * The address is typed by any signed-in person, and the answers of that server (download links, redirects) name
 * further addresses, so every hop goes through the guarded fetch of the assistant: the addresses a name resolves
 * to are checked at connect time, and the socket can only open to a checked one.
 *
 *  - Public addresses are allowed. Private and loopback ones only for the hosts the operator lists in
 *    FOLIO_CONFLUENCE_PRIVATE_HOSTS (an on-premises Confluence); link-local and cloud metadata addresses never.
 *  - Redirects are followed by hand, each hop with the same check.
 *  - The credential goes to the origin the person named and nowhere else. Confluence Cloud redirects attachment
 *    downloads to a media host with a signed URL: that hop works, without the credential.
 */
import { createGuardedFetch } from './assistant/guardedFetch.js';
import { EndpointGuardError, isListedHost } from './assistant/endpointGuard.js';

const MAX_REDIRECTS = 5;

/** A Confluence address this server must not connect to. The message is safe to show to the person importing. */
export class ConfluenceAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfluenceAddressError';
  }
}

/** JSON made of small values takes about twenty times its size in memory. */
const MAX_JSON_BYTES = 8 * 1024 * 1024;

const guardedFetches = (maxBytes?: number) => ({
  publicOnly: createGuardedFetch('user', { returnRedirects: true, maxBytes }),
  privateAllowed: createGuardedFetch('instance', { returnRedirects: true, maxBytes }),
});
const forJson = guardedFetches(MAX_JSON_BYTES);
const forFiles = guardedFetches(); // the 64 MB of guardedFetch.ts, the largest attachment the import keeps

function parseTarget(raw: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    throw new ConfluenceAddressError('Confluence address is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConfluenceAddressError('Confluence address must start with http:// or https://');
  if (url.username || url.password) throw new ConfluenceAddressError('Confluence address must not contain a user name or password');
  return url;
}

export interface ConfluenceRequest {
  /** The address the person named; the credential is sent to its origin only. */
  base: string;
  authHeader: string;
  timeoutMs: number;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** `manual` hands a 3xx back to the caller instead of following it. */
  redirect?: 'follow' | 'manual';
  /** The answer is a file, not JSON, and may be larger. */
  file?: boolean;
}

export async function confluenceFetch(target: string, req: ConfluenceRequest): Promise<Response> {
  const signal = AbortSignal.timeout(req.timeoutMs);
  const { publicOnly, privateAllowed } = req.file ? forFiles : forJson;
  const home = parseTarget(req.base).origin;
  let url = parseTarget(target);
  // Once a redirect left the home origin the credential stays off, also when a later hop leads back.
  let withCredential = url.origin === home;
  for (let hop = 0; ; hop++) {
    const guarded = isListedHost(url, process.env.FOLIO_CONFLUENCE_PRIVATE_HOSTS) ? privateAllowed : publicOnly;
    let res: Response;
    try {
      res = await guarded(url, {
        method: req.method ?? 'GET',
        headers: { ...req.headers, ...(withCredential ? { Authorization: req.authHeader } : {}) },
        body: req.body,
        signal,
      });
    } catch (err) {
      if (!(err instanceof EndpointGuardError)) throw err;
      throw new ConfluenceAddressError(
        guarded === privateAllowed
          ? `"${url.hostname}" is a link-local or cloud metadata address and cannot be used`
          : `"${url.hostname}" is on a private or local address; the server operator can allow it with FOLIO_CONFLUENCE_PRIVATE_HOSTS`,
      );
    }
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!location || req.redirect === 'manual') return res;
    await res.body?.cancel();
    if (hop >= MAX_REDIRECTS) throw new Error('Confluence redirects too many times');
    url = parseTarget(location, url);
    withCredential &&= url.origin === home;
  }
}
