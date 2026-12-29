/**
 * Who may be in a collaboration room, asked at two moments by ONE function:
 * when a socket connects (collab.ts attachToServer) and again whenever access
 * may have changed while it is open (`recheckOpenSockets`).
 *
 * A socket is given its role once, at upgrade. Without the second moment a
 * removed member, a demoted editor or the holder of a revoked share link kept
 * reading and writing until they closed the tab. The database says when to look
 * (db/migrations/082_access_change_notify.sql, and 031_tree_change_notify.sql
 * for a page that leaves the index; both heard by treeSignal.ts), a slow
 * timer there covers what no trigger sees (an expired session, a signal lost
 * while the LISTEN connection was down).
 *
 * A socket whose access is gone or less than what it can do is CLOSED, never
 * changed in place: the client reconnects by itself, keeps its document, and is
 * judged afresh — read-only after a demotion, refused when nothing is left. A
 * question the database could not answer closes nothing.
 */
import type { SpaceRole, User } from '../shared/contracts.js';
import { roleAtLeast } from './access/roles.js';
import * as session from './auth/session.js';
import { shareGrantsPage } from './export/shareScope.js';
import { SOCKET_TERMINATE_MS, type ClosableSocket } from './liveConnections.js';
import { isPublicPage } from './publicSites.js';
import * as shares from './shares.js';
import * as storage from './storage.js';
import type { PageIndexEntry } from './storage.js';

/** WebSocket close code for "your access to this page changed" (private-use range 4000-4999). */
export const ACCESS_CHANGED_CLOSE_CODE = 4403;

/** What a client presented when it connected; judged again as it is, never taken from anywhere else. */
export interface CollabCredentials {
  sessionToken: string | undefined;
  shareToken: string | null;
  /** The account the tab believes it is signed in as (`offlineOwner`). */
  expectedOwner: string | null;
}

export interface CollabAccess {
  role: SpaceRole;
  /** What opened the room: the caller's own session, a share link, or a published space. */
  via: 'session' | 'share' | 'public';
  /** Git author of a guest's edits; absent for a session (the user themselves). */
  guestIdentity?: { name: string; email: string };
}

/**
 * The access of `user` (the owner of the credentials' session, or null) to the
 * room of `entry`; undefined = none.
 *
 * Fix/share-identity: the SESSION wins whenever it grants this user any
 * real access (viewer+) to THIS page — own name/colour in presence, own
 * git commit authorship (gitSync.recordEditor), own role, full
 * stop, regardless of any `?share=` token also sitting in the query
 * string. A share link only ever falls back into play for the other
 * two cases: no session at all, or a session that grants NOTHING on
 * this specific page. This does NOT let a share token upgrade a session's
 * own (lower) role — a session viewer stays a viewer even through an
 * edit link.
 */
export async function resolveCollabAccess(user: User | null, credentials: CollabCredentials, entry: PageIndexEntry): Promise<CollabAccess | undefined> {
  const access = await grantFor(user, credentials.shareToken, entry);
  // A reconnect may carry a different cookie after another tab signs in.
  // The expected account narrows access only. It never authenticates the socket.
  const { expectedOwner } = credentials;
  if (expectedOwner !== null && (access?.via !== 'session' || expectedOwner !== user?.id)) return undefined;
  return access;
}

async function grantFor(user: User | null, shareToken: string | null, entry: PageIndexEntry): Promise<CollabAccess | undefined> {
  const sessionRole = user ? await session.effectivePageRole(user, entry) : undefined;
  if (sessionRole) return { role: sessionRole, via: 'session' };

  // No cookie session, OR a session with no access to this page at all
  // — round 8: a share-link token in the query string is the only
  // other way in, and it grants access to exactly THIS page (the one
  // it was created for), never a whole space. Wrong page, wrong/
  // unknown/revoked token, or no token at all all fail the same way.
  //
  // R23 tail (child navigation in the public share): an includeChildren
  // token ALSO opens the rooms of the pages it collates — as VIEWER
  // only, whatever the token's mode. That is what lets a shared child
  // TABLE render live for a guest (the read-only table surface is the
  // same WS-backed component the root uses); editing stays exactly
  // where it was — the token's own page. Membership is shareGrantsPage
  // (export/shareScope.ts): the index-based subtree set, never a path
  // prefix, so `foo-bar` does not open under a share of `foo`; a
  // single-page token's set holds only its own page, so this branch
  // grants it nothing new.
  const share = shareToken ? await shares.resolveShareToken(shareToken) : undefined;
  if (share) {
    const guestIdentity = { name: `Guest via share ${share.id.slice(0, 8)}`, email: 'guest@folio.local' };
    if (share.pageId === entry.id) return { role: share.mode === 'edit' ? 'editor' : 'viewer', via: 'share', guestIdentity };
    if (await shareGrantsPage(shareToken!, entry.id)) return { role: 'viewer', via: 'share', guestIdentity };
  }
  // Public sites: a page of a PUBLISHED space (not restricted, not
  // `.agent/**`, not a template) opens, read-only, for anybody — that is
  // what lets a table render live on the public site. Never an editor, and
  // never a restricted page: isPublicPage answers false for those.
  if (await isPublicPage(entry)) return { role: 'viewer', via: 'public', guestIdentity: { name: 'Public visitor', email: 'guest@folio.local' } };
  return undefined;
}

// ---------------------------------------------------------------------------
// The open sockets, judged again
// ---------------------------------------------------------------------------

interface OpenSocket {
  socket: ClosableSocket & { removeAllListeners(event: 'message'): unknown };
  credentials: CollabCredentials;
  entry: PageIndexEntry;
  granted: CollabAccess;
}

const open = new Set<OpenSocket>();

/** Counts the re-checks asked for, so that one asked for while a socket was still connecting is not missed (trackCollabSocket). */
let requested = 0;
let running: Promise<void> | null = null;

/** Questions asked at once: a re-check must not take the connection pool from the requests. */
const PARALLEL_CHECKS = 4;

/** Taken before a connecting client's access is resolved; handed to trackCollabSocket. */
export function accessMark(): number {
  return requested;
}

/** Remembers a socket until it closes. `mark`: accessMark() from before `granted` was resolved. */
export function trackCollabSocket(entry: OpenSocket, mark: number): void {
  open.add(entry);
  const forget = (): void => {
    open.delete(entry);
  };
  entry.socket.on('close', forget);
  entry.socket.on('error', forget);
  // Access changed between the answer and now (seeding a room takes a moment): that re-check did not see this socket.
  if (mark !== requested) void recheckOpenSockets();
}

/**
 * Everything the socket can do is still allowed. A socket either writes or reads, so a space administrator who is now an
 * editor stays connected. A guest who has since become a member may stay; a member who is now only a guest may not.
 */
function stillCovers(granted: CollabAccess, now: CollabAccess | undefined): boolean {
  if (!now || (roleAtLeast(granted.role, 'editor') && !roleAtLeast(now.role, 'editor'))) return false;
  return now.via === granted.via || now.via === 'session';
}

function closeForAccess(entry: OpenSocket): void {
  open.delete(entry);
  // Nothing more is taken from this client; what the room accepted before stays and is saved as usual.
  entry.socket.removeAllListeners('message');
  try {
    entry.socket.close(ACCESS_CHANGED_CLOSE_CODE, 'access changed');
    // A peer that never answers the close handshake must not keep the connection alive.
    setTimeout(() => entry.socket.terminate?.(), SOCKET_TERMINATE_MS).unref?.();
  } catch {
    entry.socket.terminate?.();
  }
}

/**
 * Resolves the access of every open socket again and closes those that lost
 * some. One question per (credentials, page) however many tabs share it, a few
 * at a time; nothing at all when no socket is open. Calls during a run are
 * folded into one more run after it.
 */
export function recheckOpenSockets(): Promise<void> {
  requested += 1;
  running ??= (async () => {
    let seen: number;
    do {
      seen = requested;
      await recheckOnce();
    } while (seen !== requested);
  })().finally(() => {
    running = null;
  });
  return running;
}

async function recheckOnce(): Promise<void> {
  const groups = new Map<string, OpenSocket[]>();
  for (const entry of open) {
    const { sessionToken, shareToken, expectedOwner } = entry.credentials;
    const key = JSON.stringify([entry.entry.id, sessionToken ?? null, shareToken, expectedOwner]);
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  // Resolved without touchSession: a re-check is not the person being active.
  const users = new Map<string | undefined, Promise<User | null>>();
  const userOf = (token: string | undefined): Promise<User | null> => {
    let user = users.get(token);
    if (!user) users.set(token, (user = session.userForToken(token)));
    return user;
  };
  const queue = [...groups.values()];
  const worker = async (): Promise<void> => {
    for (let group = queue.pop(); group; group = queue.pop()) {
      const [first] = group;
      try {
        // A page that is out of the index at the moment (the trash, a sync replacing files) is judged where it last was.
        const current = await storage.getEntry(first.entry.id);
        const entry = current ?? first.entry;
        const now = await resolveCollabAccess(await userOf(first.credentials.sessionToken), first.credentials, entry);
        for (const socket of group) {
          // A visitor has no access of their own to keep: a page that is out of the index is not published.
          const published = current !== undefined || socket.granted.via !== 'public';
          if (published && stillCovers(socket.granted, now)) socket.entry = entry;
          else if (open.has(socket)) closeForAccess(socket);
        }
      } catch (err) {
        // The database did not answer: that says nothing about anybody's access. The next change or the timer asks again.
        // eslint-disable-next-line no-console
        console.warn(`[collab] could not re-check access to page ${first.entry.id}: ${(err as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL_CHECKS, queue.length) }, worker));
}
