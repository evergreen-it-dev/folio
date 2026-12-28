/**
 * Where an OpenAI-compatible provider may point (SSRF guard).
 *
 *  - Cloud metadata and link-local addresses (169.254.0.0/16, 100.100.100.200, fe80::/10, fd00:ec2::254,
 *    metadata.google.internal and IPv4-mapped forms) are refused for everyone.
 *  - An instance admin (scope `instance`) and the operator's environment variables may use any http/https URL,
 *    localhost and the LAN included: they already control the server.
 *  - A space admin (`space`) and a member (`user`) may use only public https URLs.
 *
 * The URL is checked when it is saved AND before every request (DNS is resolved and every address checked).
 * The requests go through guardedFetch.ts, which runs the same per-address policy at connect time (DNS rebinding
 * cannot swap the address after the check) and refuses redirects.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isPublicAddress } from '../oauth/cimd.js';

export type EndpointScope = 'user' | 'space' | 'instance' | 'environment';

/** The message is safe to show to the person who typed the URL. */
export class EndpointGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EndpointGuardError';
  }
}

export type HostResolver = (host: string) => Promise<string[]>;

const BLOCKED_NAMES = new Set(['metadata.google.internal', 'metadata', 'instance-data', 'instance-data.ec2.internal']);

function metadataV4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
  return (parts[0] === 169 && parts[1] === 254) || ip === '100.100.100.200';
}

/** Cloud metadata and link-local addresses: refused whatever the scope. */
export function isMetadataAddress(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, '');
  const kind = isIP(ip);
  if (kind === 4) return metadataV4(ip);
  if (kind !== 6) return false;
  if (ip === 'fd00:ec2::254' || ip === 'fd00:ec2:0:0:0:0:0:254') return true;
  if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;
  const dotted = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return metadataV4(dotted[1]!);
  const hex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return metadataV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return false;
}

function privateScope(scope: EndpointScope): boolean {
  return scope === 'user' || scope === 'space';
}

const metadataRefusal = (): EndpointGuardError => new EndpointGuardError('This address is a cloud metadata or link-local address and cannot be used');
const privateRefusal = (): EndpointGuardError => new EndpointGuardError('Only public https addresses can be used here; an instance admin can connect a private or local server');

/** Syntax and literal-address checks, no network. Returns the URL without query, hash and trailing slash. */
export function validateBaseUrl(raw: unknown, scope: EndpointScope): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new EndpointGuardError('Enter the base URL of the server');
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new EndpointGuardError('The base URL is not valid; expected something like https://host/v1');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new EndpointGuardError('The base URL must start with http:// or https://');
  if (url.username || url.password) throw new EndpointGuardError('The base URL must not contain a user name or password; enter the key separately');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (BLOCKED_NAMES.has(host) || isMetadataAddress(host)) throw metadataRefusal();
  if (privateScope(scope)) {
    if (url.protocol !== 'https:') throw privateRefusal();
    if (host === 'localhost' || host.endsWith('.localhost') || (isIP(host) && !isPublicAddress(host))) throw privateRefusal();
  }
  url.hash = '';
  url.search = '';
  return url.toString().replace(/\/+$/, '');
}

/** The per-address policy of a scope, applied to every address a name resolves to (also at connect time). */
export function assertAllowedAddress(address: string, scope: EndpointScope): void {
  if (isMetadataAddress(address)) throw metadataRefusal();
  if (privateScope(scope) && !isPublicAddress(address)) throw privateRefusal();
}

/** Whether the operator listed the host of `url` (`wiki.example.com`, or `wiki.example.com:8443` for one port) as one that may be on a private or loopback address. */
export function isListedHost(url: URL, list: string | undefined): boolean {
  const listed = (list ?? '').split(',').map((h) => h.trim().toLowerCase());
  const port = url.port || ({ 'https:': '443', 'ssh:': '22' }[url.protocol] ?? '80');
  const host = url.hostname.toLowerCase();
  return listed.includes(host) || listed.includes(`${host}:${port}`);
}

const defaultResolver: HostResolver = async (host) => (await lookup(host, { all: true })).map((entry) => entry.address);

/**
 * The full check before a request: syntax, then DNS, every address. A name that does not resolve is refused for
 * the restricted scopes (it cannot be proven public) and left to the request for the others.
 */
export async function assertAllowedEndpoint(raw: string, scope: EndpointScope, resolve: HostResolver = defaultResolver): Promise<string> {
  const clean = validateBaseUrl(raw, scope);
  const host = new URL(clean).hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return clean;
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    if (privateScope(scope)) throw new EndpointGuardError('The host name of the base URL could not be resolved');
    return clean;
  }
  for (const address of addresses) assertAllowedAddress(address, scope);
  return clean;
}
