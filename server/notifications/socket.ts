/**
 * The `/events` socket (round 31) — a subscription PER USER, not per page:
 * a person has one notification feed however many tabs they open.
 *
 * It lives as a second `upgrade` listener next to collab.attachToServer:
 * both return EARLY for a path that is not theirs (`/collab` there,
 * `/events` here), so the order of registration does not matter and the
 * editor's socket stays untouched. Authorization is the same as in collab: a
 * raw upgrade never passes through Fastify/@fastify/cookie, so the cookie is
 * parsed by hand (session.parseCookieHeader + session.userForToken). A PAT
 * deliberately does not come here — as with /collab, this is a browser thing.
 */
import type { Server as HttpServer } from 'node:http';
import * as WS from 'ws';
import * as session from '../auth/session.js';
import { trackConnection } from '../liveConnections.js';
import { acceptsTraffic, getHeldLease } from '../cluster/index.js';
import type { NotificationSocketEvent } from '../../shared/contracts.js';

/**
 * ~25 s: proxies (nginx/Traefik) usually cut quiet connections at 60 s, and
 * the feed is silent for hours — without a ping a tab is "alive" exactly
 * until the first pause. The same approach as in the agent's stream
 * (server/assistant/routes.ts).
 */
const PING_INTERVAL_MS = 25_000;

/** user_id -> all of their open tabs. */
const connectionsByUser = new Map<string, Set<WS.WebSocket>>();

/**
 * Which session cookie each open connection was authorized with. The socket is
 * authenticated once, at upgrade; a feature that fans out something about a
 * SPACE (the "tree changed" signal) must be able to ask again, at send time,
 * whether that session still exists and may still read the space — so the
 * token stays with the connection (in memory only, the same string the
 * upgrade request carried).
 */
const sessionTokenOf = new WeakMap<WS.WebSocket, string>();

function register(userId: string, token: string, conn: WS.WebSocket): void {
  sessionTokenOf.set(conn, token);
  // Closed when the session is revoked / the account deactivated (liveConnections.ts).
  trackConnection(userId, token, conn);
  let set = connectionsByUser.get(userId);
  if (!set) {
    set = new Set();
    connectionsByUser.set(userId, set);
  }
  set.add(conn);

  const ping = setInterval(() => {
    if (conn.readyState === conn.OPEN) conn.send(JSON.stringify({ type: 'ping' } satisfies NotificationSocketEvent));
  }, PING_INTERVAL_MS);
  // unref: the ping timer must not keep the process alive by itself.
  ping.unref?.();

  const teardown = (): void => {
    clearInterval(ping);
    const current = connectionsByUser.get(userId);
    if (!current) return;
    current.delete(conn);
    // An empty Set would stay in the map forever — for an instance with a
    // thousand users that is a slow leak that never shows itself as a failure.
    if (current.size === 0) connectionsByUser.delete(userId);
  };

  conn.on('close', teardown);
  conn.on('error', teardown);
}

/**
 * Send an event to all tabs of a user. The person not being online is NOT an
 * error: the feed will catch up with the next GET /api/notifications; the
 * socket here only makes the row appear sooner.
 */
export function sendToUser(userId: string, event: NotificationSocketEvent): void {
  const set = connectionsByUser.get(userId);
  if (!set || set.size === 0) return;
  const payload = JSON.stringify(event);
  for (const conn of set) {
    if (conn.readyState !== conn.OPEN) continue;
    try {
      conn.send(payload);
    } catch {
      // A break during the write — the connection will reach 'close' by itself and be cleaned up.
    }
  }
}

/** The distinct session tokens of every open connection — the input of the "who may hear about this space" question. */
export function openSessionTokens(): string[] {
  const tokens = new Set<string>();
  for (const set of connectionsByUser.values()) {
    for (const conn of set) {
      const token = sessionTokenOf.get(conn);
      if (token !== undefined && conn.readyState === conn.OPEN) tokens.add(token);
    }
  }
  return [...tokens];
}

/** Send an event to every open connection authorized with one of these session tokens. Not being online is not an error. */
export function sendToSessions(tokens: ReadonlySet<string>, event: NotificationSocketEvent): void {
  if (tokens.size === 0) return;
  const payload = JSON.stringify(event);
  for (const set of connectionsByUser.values()) {
    for (const conn of set) {
      const token = sessionTokenOf.get(conn);
      if (token === undefined || !tokens.has(token) || conn.readyState !== conn.OPEN) continue;
      try {
        conn.send(payload);
      } catch {
        // A break during the write — the connection will reach 'close' by itself and be cleaned up.
      }
    }
  }
}

/** How many tabs a user holds now — for diagnostics and tests. */
export function connectionCountForUser(userId: string): number {
  return connectionsByUser.get(userId)?.size ?? 0;
}

function rejectUpgrade(socket: { write: (chunk: string) => void; destroy: () => void }, status: number, statusText: string): void {
  socket.write(`HTTP/1.1 ${status} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/** Cluster drain or fence: every /events socket goes (1012: the client reconnects, to the new leader). `immediate`: no close handshake wait. */
export function closeAll(immediate: boolean): void {
  for (const set of [...connectionsByUser.values()]) {
    for (const conn of [...set]) {
      try {
        conn.close(1012);
      } catch {
        // already closed
      }
      if (immediate) conn.terminate();
      else setTimeout(() => conn.terminate(), 1_500).unref();
    }
  }
}

export function attachToServer(httpServer: HttpServer): void {
  // Only the server speaks on this socket: nothing a client has to send is large (ws would take 100 MiB).
  const wss = new WS.WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  httpServer.on('upgrade', (req, socket, head) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://internal');
      // An early return for paths that are not ours — otherwise this
      // listener would cut /collab connections, which the neighbor serves.
      if (url.pathname !== '/events') return;
      // A standby, draining or fenced pod takes no socket (cluster mode).
      if (!acceptsTraffic()) {
        rejectUpgrade(socket, 503, 'Service Unavailable');
        return;
      }

      const generation = getHeldLease()?.generation;
      const token = session.upgradeSessionToken(req);
      const user = await session.userForToken(token);
      if (!user || user.disabled || !token) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }

      if (!acceptsTraffic() || generation !== getHeldLease()?.generation) return rejectUpgrade(socket, 503, 'Service Unavailable');
      wss.handleUpgrade(req, socket, head, (conn) => {
        register(user.id, token, conn);
      });
    })().catch(() => {
      rejectUpgrade(socket, 500, 'Internal Server Error');
    });
  });
}
