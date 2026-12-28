/**
 * A small fetch for OpenAI-compatible servers whose connection is pinned to checked addresses.
 *
 * assertAllowedEndpoint resolves DNS and checks the addresses, but a plain fetch() resolves the name again when
 * it connects, so a hostname could answer with a public address for the check and a private one for the
 * connection (DNS rebinding). This client uses node:http / node:https with a `lookup` hook that runs the scope
 * policy (endpointGuard.assertAllowedAddress) on every address the name resolves to, so the socket can only be
 * opened to an address that passed. A literal IP is checked before connecting. Redirects are never followed (a
 * 3xx is an error, or the caller's with `returnRedirects`), TLS verification is the Node default, and the answer is a web Response whose body streams.
 */
import * as dns from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { assertAllowedAddress, EndpointGuardError, type EndpointScope } from './endpointGuard.js';

export interface GuardedFetchOptions {
  /** Resolves a name to every address; tests inject a fake. Defaults to dns.lookup with `all: true`. */
  resolve?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  /** Hands a 3xx to the caller, who checks the next address itself. Default: a 3xx is an error. */
  returnRedirects?: boolean;
  /** The largest answer read; past it the body fails and the connection closes. Default: MAX_RESPONSE_BYTES. */
  maxBytes?: number;
  /** Idle limit of the socket in ms. */
  socketTimeoutMs?: number;
}

/** Room for the longest streamed model answer (about 350 bytes per token) and for the largest Confluence attachment the import keeps. */
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

const defaultResolve: NonNullable<GuardedFetchOptions['resolve']> = (host) => dns.promises.lookup(host, { all: true });

function toTypeError(error: unknown): Error {
  if (error instanceof EndpointGuardError) return error;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return error;
  const wrapped = new TypeError('fetch failed');
  (wrapped as { cause?: unknown }).cause = error;
  return wrapped;
}

function makeLookup(scope: EndpointScope, resolve: NonNullable<GuardedFetchOptions['resolve']>): typeof dns.lookup {
  return ((hostname: string, options: dns.LookupOptions | number | undefined, callback: (...args: unknown[]) => void) => {
    const opts = typeof options === 'object' && options !== null ? options : {};
    resolve(hostname).then(
      (list) => {
        try {
          if (list.length === 0) throw new EndpointGuardError('The host name of the base URL could not be resolved');
          for (const entry of list) assertAllowedAddress(entry.address, scope);
        } catch (error) {
          return callback(error);
        }
        if (opts.all) return callback(null, list);
        return callback(null, list[0]!.address, list[0]!.family);
      },
      (error: unknown) => callback(error),
    );
  }) as typeof dns.lookup;
}

/** A remote server sent more than is taken from it. The message is safe to show. */
export class RemoteLimitError extends Error {}

/** Passes a body on until it is larger than `maxBytes`; the error then closes the connection as well. */
function limitBytes(maxBytes: number): TransformStream<Uint8Array, Uint8Array> {
  let received = 0;
  return new TransformStream({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > maxBytes) throw new RemoteLimitError(`The answer of the server is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`);
      controller.enqueue(chunk);
    },
  });
}

/** A `fetch` for one URL policy: POST/GET with string bodies, streaming responses, no redirects. */
export function createGuardedFetch(scope: EndpointScope, options: GuardedFetchOptions = {}): typeof fetch {
  const lookup = makeLookup(scope, options.resolve ?? defaultResolve);
  // Its own connection pools: a socket somebody else opened to the same host (the global agent) never passed this
  // policy's lookup, and must not be reused for it.
  const agents = { http: new http.Agent({ keepAlive: true }), https: new https.Agent({ keepAlive: true }) };
  return ((input: string | URL | Request, init: RequestInit = {}): Promise<Response> =>
    new Promise<Response>((resolve, reject) => {
      let url: URL;
      try {
        url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new EndpointGuardError('The base URL must start with http:// or https://');
        const literal = url.hostname.replace(/^\[|\]$/g, '');
        if (isIP(literal)) assertAllowedAddress(literal, scope);
      } catch (error) {
        return reject(toTypeError(error));
      }
      const signal = init.signal ?? undefined;
      if (signal?.aborted) return reject(signal.reason instanceof Error ? signal.reason : new DOMException('This operation was aborted', 'AbortError'));
      const headers: Record<string, string> = { 'accept-encoding': 'identity' };
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const body = typeof init.body === 'string' ? init.body : undefined;
      if (init.body !== undefined && init.body !== null && body === undefined) return reject(new TypeError('The guarded fetch sends string bodies only'));
      if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body));
      const mod = url.protocol === 'https:' ? https : http;
      const req = mod.request(url, { agent: url.protocol === 'https:' ? agents.https : agents.http, method: init.method ?? 'GET', headers, lookup, signal, timeout: options.socketTimeoutMs ?? 120_000 }, (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && !options.returnRedirects) {
          res.destroy(); // its body may have no end
          return reject(new TypeError('The server answered with a redirect, which is not followed'));
        }
        // Headers and Response refuse what node's parser lets through (a status of 999, a control character in the reason
        // phrase). Nobody catches an exception thrown in this callback: it would end the process.
        try {
          const responseHeaders = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
            else if (value !== undefined) responseHeaders.set(key, value);
          }
          const empty = status === 204 || status === 205 || status === 304 || req.method === 'HEAD';
          const init = { status, statusText: res.statusMessage ?? '', headers: responseHeaders };
          if (empty) res.destroy();
          resolve(new Response(empty ? null : (Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>).pipeThrough(limitBytes(options.maxBytes ?? MAX_RESPONSE_BYTES)), init));
        } catch (error) {
          res.destroy();
          reject(toTypeError(error));
        }
      });
      req.on('timeout', () => req.destroy(new Error('The server did not answer in time')));
      req.on('error', (error) => reject(toTypeError(error)));
      req.end(body);
    })) as typeof fetch;
}
