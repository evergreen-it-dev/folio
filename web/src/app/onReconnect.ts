import type { WebsocketProvider } from 'y-websocket';

/**
 * Calls `restart` when `provider` connects again after a drop. For a session that only reads and has no account: the
 * server builds its document for as long as somebody reads it (server/shownRoom.ts), so the copy this tab holds does
 * not merge with the one it would get now.
 */
export function onReconnect(provider: WebsocketProvider, restart: () => unknown): void {
  let connected = false;
  provider.on('status', ({ status }: { status: string }) => {
    if (status !== 'connected') return;
    if (connected) restart();
    connected = true;
  });
}
