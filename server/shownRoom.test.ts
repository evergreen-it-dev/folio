/** The socket side of server/shownRoom.ts, without a network: what passes between a visitor and the editors' room. */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { serveShownRoom } from './shownRoom.js';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function visitor(room: Y.Doc) {
  const sent: Uint8Array[] = [];
  const conn = Object.assign(new EventEmitter(), { send: (frame: Uint8Array) => void sent.push(frame) });
  const socket = conn as unknown as { on(event: string, listener: (data: Uint8Array) => void): void; send(frame: Uint8Array): void };
  const project = vi.fn((shown: Y.Doc) => void shown.getMap('page').set('title', room.getMap('page').get('title')));
  serveShownRoom(conn, room, project);
  const reachedRoom: Uint8Array[] = [];
  socket.on('message', (data) => void reachedRoom.push(data)); // as setupWSConnection does
  return { conn, socket, sent, project, reachedRoom };
}

it('passes awareness on in both directions and nothing else', () => {
  const { conn, socket, sent, reachedRoom } = visitor(new Y.Doc());
  for (const type of [0, 1, 2]) {
    socket.send(new Uint8Array([type, 2, 0]));
    conn.emit('message', new Uint8Array([type, 2, 0]));
  }
  conn.emit('message', new Uint8Array([]));
  expect(sent.map((frame) => frame[0])).toEqual([1]);
  expect(reachedRoom.map((frame) => frame[0])).toEqual([1]);
});

it('sends something at least every 15 seconds, so that the client does not take the connection for dead', () => {
  const { sent } = visitor(new Y.Doc());
  vi.advanceTimersByTime(60_000);
  expect(sent.length).toBeGreaterThanOrEqual(4);
});

it('follows the room while somebody reads and stops with the last reader', () => {
  const room = new Y.Doc();
  const { conn, project, sent } = visitor(room);
  const second = visitor(room);
  expect(second.project).not.toHaveBeenCalled(); // one document for both
  const change = (title: string) => {
    room.getMap('page').set('title', title);
    vi.advanceTimersByTime(1000);
  };
  change('one');
  expect(sent).toHaveLength(1);
  expect(second.sent).toHaveLength(1);
  conn.emit('close');
  change('two');
  expect(sent).toHaveLength(1);
  expect(second.sent).toHaveLength(2);
  const runs = project.mock.calls.length;
  second.conn.emit('close');
  change('three');
  expect(project).toHaveBeenCalledTimes(runs);
  expect(vi.getTimerCount()).toBe(0);
});

it('waits longer between refreshes that take long', () => {
  const room = new Y.Doc();
  const { project } = visitor(room);
  project.mockImplementation(() => void vi.advanceTimersByTime(200)); // the time it takes
  const change = (title: string) => room.getMap('page').set('title', title);
  change('one');
  vi.advanceTimersByTime(300);
  expect(project).toHaveBeenCalledTimes(2);
  change('two');
  vi.advanceTimersByTime(1900);
  expect(project).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(200);
  expect(project).toHaveBeenCalledTimes(3);
});

it('keeps the last good document when the room cannot be read', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const room = new Y.Doc();
  const { project, sent } = visitor(room);
  project.mockImplementation(() => {
    throw new Error('not a table');
  });
  room.getMap('page').set('title', 'broken');
  vi.advanceTimersByTime(1000);
  expect(sent).toEqual([]);
  expect(log).toHaveBeenCalledOnce();
  log.mockRestore();
});
