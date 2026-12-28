/**
 * What a read-only visitor without an account (a public site, a view link) gets of a data table or a whiteboard over
 * /collab. The room itself is the editors' working state: it keeps the values of deleted columns for undo, deleted
 * shapes and images, and account ids. Such a visitor is served a second document instead, built only from what the
 * page shows (`project`) and brought up to date after each change of the room.
 *
 * The second document lives as long as somebody reads it and shares no history with the next one, so a client must
 * not carry its copy into a new connection (useTableCollab / useBoardCollabSession start afresh).
 */
import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
/** Wait after a change of the room, longer when `project` is slow: the refresh of a table with 20,000 rows takes 0.1 s of the event loop. */
const REFRESH_MS = 300;
const REFRESH_WAIT_PER_COST = 10;
/** y-websocket gives up on a connection that is silent for 30 s, and a public visitor is sent no awareness. */
const KEEP_ALIVE_MS = 15_000;

type Send = (frame: Uint8Array) => void;
export type Project = (shown: Y.Doc) => void;

interface ShownRoom {
  doc: Y.Doc;
  readers: Set<Send>;
  close(): void;
}

const shownRooms = new WeakMap<Y.Doc, ShownRoom>();

function syncFrame(write: (encoder: encoding.Encoder) => void): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, MESSAGE_SYNC);
  write(encoder);
  return encoding.toUint8Array(encoder);
}

function openShownRoom(room: Y.Doc, project: Project): ShownRoom {
  const doc = new Y.Doc();
  const readers = new Set<Send>();
  let cost = 0;
  const refresh = (): void => {
    const started = performance.now();
    try {
      doc.transact(() => project(doc));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[collab] could not refresh what visitors see:', err);
    }
    cost = performance.now() - started;
  };
  refresh();
  const broadcast = (update: Uint8Array): void => {
    const frame = syncFrame((encoder) => syncProtocol.writeUpdate(encoder, update));
    for (const send of readers) send(frame);
  };
  doc.on('update', broadcast);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onRoomUpdate = (): void => {
    timer ??= setTimeout(() => {
      timer = undefined;
      refresh();
    }, Math.max(REFRESH_MS, REFRESH_WAIT_PER_COST * cost));
  };
  room.on('update', onRoomUpdate);
  const nothing = Y.encodeStateAsUpdate(new Y.Doc());
  const keepAlive = setInterval(() => broadcast(nothing), KEEP_ALIVE_MS);
  keepAlive.unref();
  return {
    doc,
    readers,
    close() {
      room.off('update', onRoomUpdate);
      clearTimeout(timer);
      clearInterval(keepAlive);
      shownRooms.delete(room);
      doc.destroy();
    },
  };
}

/** The answer to a client's sync step 1, or undefined for a frame that is none and for a client that holds another document. */
function answer(doc: Y.Doc, raw: Uint8Array): Uint8Array | undefined {
  try {
    const decoder = decoding.createDecoder(raw);
    if (decoding.readVarUint(decoder) !== MESSAGE_SYNC || decoding.readVarUint(decoder) !== syncProtocol.messageYjsSyncStep1) return undefined;
    const vector = decoding.readVarUint8Array(decoder);
    // Merged with a copy from an earlier connection, every row would be there twice.
    const known = Y.decodeStateVector(Y.encodeStateVector(doc));
    if ([...Y.decodeStateVector(vector).keys()].some((client) => !known.has(client))) return undefined;
    return syncFrame((encoder) => syncProtocol.writeSyncStep2(encoder, doc, vector));
  } catch {
    return undefined;
  }
}

/**
 * Must run before setupWSConnection, after makeReadOnly / makeSilentViewer: from then on nothing but awareness passes
 * between this socket and the room, in either direction.
 */
export function serveShownRoom(conn: unknown, room: Y.Doc, project: Project): void {
  const socket = conn as {
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    send(data: unknown, ...rest: unknown[]): unknown;
  };
  const on = socket.on.bind(socket);
  const send = socket.send.bind(socket);
  const bytes = (data: unknown): Uint8Array => (data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer));
  const isAwareness = (data: unknown): boolean => bytes(data)[0] === MESSAGE_AWARENESS;

  let shown = shownRooms.get(room);
  if (!shown) shownRooms.set(room, (shown = openShownRoom(room, project)));
  const { doc, readers, close } = shown;
  const reader: Send = (frame) => void send(frame);
  readers.add(reader);
  on('message', (data) => {
    const reply = answer(doc, bytes(data));
    if (reply) send(reply);
  });
  on('close', () => {
    if (readers.delete(reader) && readers.size === 0) close();
  });

  socket.on = (event, listener) => on(event, event === 'message' ? (data) => { if (isAwareness(data)) listener(data); } : listener);
  socket.send = (data, ...rest) => (isAwareness(data) ? send(data, ...rest) : undefined);
}
