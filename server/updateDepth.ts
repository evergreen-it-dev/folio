/**
 * How deep a Yjs update nests. Yjs deletes, and reads back, nested types by recursion: some 2,000 levels, a message of
 * 24 KB, overflow the stack halfway through a delete, and the state left behind can never be loaded again, neither by
 * the server nor by a browser. So such an update is refused before it is applied; afterwards it is too late.
 *
 * The places are found the way Yjs finds them (Item.getMissing), so that what is judged is what gets applied.
 */
import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';

/** The deepest place of a real room is an option of a table column: columns, column, options, option. */
const MAX_TYPE_DEPTH = 8;
const MAX_JSON_DEPTH = 200;

function jsonTooDeep(root: unknown): boolean {
  let level: unknown[] = [root];
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > MAX_JSON_DEPTH) return true;
    const next: unknown[] = [];
    for (const value of level) {
      if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) continue;
      for (const item of Array.isArray(value) ? value : Object.values(value)) if (item !== null && typeof item === 'object') next.push(item);
    }
    level = next;
  }
  return false;
}

const isType = (item: Y.Item): boolean => (item.content as { type?: unknown }).type !== undefined;

function holdsDeepJson(item: Y.Item): boolean {
  const { arr, embed, value, opts } = item.content as { arr?: unknown; embed?: unknown; value?: unknown; opts?: unknown };
  return [arr, embed, value, opts].some(jsonTooDeep);
}

/**
 * Of a struct the room has in part, Yjs puts the rest behind that part, but leaves the parent and the key the update
 * names. An honest update names the same ones. With another parent the rest would lie in one type and count as lying in
 * the other; with another key, Yjs would miss it when the type is deleted, and fail for good when it cleans up.
 */
function continuesInPlace(room: Y.Doc, struct: Y.Item): boolean {
  const { client } = struct.id;
  const inRoom = (id: Y.ID): Y.Item | undefined => (id.clock < Y.getState(room.store, id.client) ? (Y.getItem(room.store, id) as Y.Item) : undefined);
  const before = inRoom(Y.createID(client, Y.getState(room.store, client) - 1))!;
  const named = struct.parent as unknown;
  let parent: unknown;
  let key = struct.parentSub;
  if (typeof named === 'string') parent = room.share.get(named);
  else if (named instanceof Y.ID) parent = (inRoom(named)?.content as { type?: unknown } | undefined)?.type;
  else {
    const left = struct.origin && inRoom(struct.origin);
    const right = struct.rightOrigin && inRoom(struct.rightOrigin);
    const beside = (struct.origin ? left : right) as Y.Item | undefined | null;
    parent = beside?.parent;
    key = beside?.parentSub ?? null;
  }
  // Both undefined or null: what it lay in is gone, and so will this be.
  const place = (before.parent as unknown) ?? null;
  if (typeof named === 'string' && !parent) return false;
  return (parent ?? null) === place && (place === null || (key ?? null) === (before.parentSub ?? null));
}

interface Places {
  update: ReturnType<typeof Y.decodeUpdate>;
  /** What Yjs will take from the update: not what `room` has already. */
  items: Y.Item[];
  placeOf: (item: Y.Item) => Place;
  /** The struct an id lies in, of the room if it has it, else of the update. */
  structAt: (id: Y.ID) => { item: Y.Item; ofRoom: boolean } | undefined;
}

interface Place {
  /** In how many types an item lies, its root type included. */
  depth: number;
  /** The key it is the value of, or null in a list. */
  key: string | null;
}

/** Throws on an update that no Yjs writes. */
function placesIn(bytes: Uint8Array, room?: Y.Doc): Places {
  const update = Y.decodeUpdate(bytes);
  const known = (client: number): number => (room ? Y.getState(room.store, client) : 0);
  const byClient = new Map<number, Y.Item[]>();
  const items: Y.Item[] = [];
  let last: { client: number; end: number } | undefined;
  const clients = new Set<number>();
  for (const struct of update.structs) {
    const { client, clock } = struct.id;
    // Of two blocks of one client Yjs takes the last, whatever the first one says; and a struct has a length.
    if (last?.client === client ? clock !== last.end : clients.has(client)) throw new Error('a client in two blocks');
    if (!(struct.length > 0)) throw new Error('an empty struct');
    clients.add(client);
    last = { client, end: clock + struct.length };
    if (!(struct instanceof Y.Item) || last.end <= known(client)) continue;
    for (const ref of [struct.origin, struct.rightOrigin, struct.parent as unknown]) {
      if (ref instanceof Y.ID && ref.client === client && ref.clock >= clock) throw new Error('a struct that refers to a later one');
    }
    if (clock < known(client) && !continuesInPlace(room!, struct)) throw new Error('a struct that says it lies elsewhere');
    items.push(struct);
    const own = byClient.get(client);
    if (own) own.push(struct);
    else byClient.set(client, [struct]);
  }

  const inUpdate = (id: Y.ID): Y.Item | undefined => {
    const own = byClient.get(id.client) ?? [];
    let lo = 0;
    let hi = own.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const item = own[mid];
      if (id.clock < item.id.clock) hi = mid - 1;
      else if (id.clock >= item.id.clock + item.length) lo = mid + 1;
      else return item;
    }
    return undefined;
  };
  const inRoom = (id: Y.ID): Place => {
    let depth = 0;
    let item: Y.Item | null = Y.getItem(room!.store, id) as Y.Item;
    const key = item.parentSub ?? null;
    while (item && depth <= MAX_TYPE_DEPTH + 1) {
      depth++;
      item = (item.parent as Y.AbstractType<unknown> | null | undefined)?._item ?? null;
    }
    return { depth, key };
  };

  const places = new Map<Y.Item, Place>();
  // An item names its parent, or else has that of its neighbour. No recursion here: the chain is as long as they made it.
  const placeOf = (start: Y.Item): Place => {
    const path: [Y.Item, number][] = [];
    const seen = new Set<Y.Item>();
    let item: Y.Item | undefined = start;
    let place: Place = { depth: 1, key: null }; // directly in a root type
    while (item) {
      const found = places.get(item);
      if (found) {
        place = found;
        break;
      }
      if (seen.has(item)) throw new Error('structs in a circle');
      seen.add(item);
      const parent = item.parent as unknown;
      const inside = parent instanceof Y.ID;
      path.push([item, inside ? 1 : 0]);
      const next: Y.ID | null = inside ? parent : parent === null ? (item.origin ?? item.rightOrigin) : null;
      if (!next) break;
      // What the room has counts, not what the update says about it: Yjs skips that.
      if (next.clock < known(next.client)) {
        place = inRoom(next);
        break;
      }
      item = inUpdate(next); // neither here nor there: it waits, and is dropped
    }
    for (let i = path.length - 1; i >= 0; i--) {
      const [of, levels] = path[i];
      // Next to a neighbour an item has its key; in a parent it names its own.
      place = { depth: place.depth + levels, key: of.origin || of.rightOrigin ? place.key : of.parentSub };
      places.set(of, place);
    }
    return place;
  };
  const structAt = (id: Y.ID) => {
    const ofRoom = id.clock < known(id.client);
    const item = ofRoom ? (Y.getItem(room!.store, id) as Y.Item) : inUpdate(id);
    return item && { item, ofRoom };
  };
  return { update, items, placeOf, structAt };
}

/**
 * The values under a key that the update cuts in two. Such a value is mostly one struct of length 1, but an undo can bring
 * back several old ones as one living struct, which is fine as long as it stays whole. Cut, its first half would stay
 * alive behind the second, where a delete misses it, and Yjs throws when it cleans up: the room tells of no change any
 * more, or its stored state does not load. No honest client cuts one: it writes behind a value, and deletes all of it.
 */
function cutValues({ update, placeOf, structAt }: Places): Set<Y.Item> {
  const deleted = new Map<number, { from: number; to: number }[]>();
  for (const [client, ranges] of update.ds.clients) {
    const merged: { from: number; to: number }[] = [];
    for (const { clock, len } of [...ranges].sort((a, b) => a.clock - b.clock)) {
      const last = merged.at(-1);
      if (last && clock <= last.to) last.to = Math.max(last.to, clock + len);
      else merged.push({ from: clock, to: clock + len });
    }
    deleted.set(client, merged);
  }
  const isGone = (item: Y.Item): boolean => {
    const { client, clock } = item.id;
    const ranges = deleted.get(client) ?? [];
    let lo = 0;
    let hi = ranges.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (clock < ranges[mid].from) hi = mid - 1;
      else if (clock >= ranges[mid].to) lo = mid + 1;
      else return clock + item.length <= ranges[mid].to;
    }
    return false;
  };
  const cut = new Set<Y.Item>();
  /** The update needs a border between `clock - 1` and `clock`. */
  const border = (client: number, clock: number): void => {
    if (clock <= 0) return;
    const found = structAt(Y.createID(client, clock));
    if (!found || found.item.id.clock >= clock || !(found.item.length > 1) || cut.has(found.item)) return;
    const { item, ofRoom } = found;
    const alive = ofRoom ? item.content !== undefined && !item.deleted : !(item.content instanceof Y.ContentDeleted);
    if (alive && (ofRoom ? (item.parentSub ?? null) : placeOf(item).key) !== null && !isGone(item)) cut.add(item);
  };
  // Of a struct the room has already, too: Yjs skips it, but cuts for its neighbours first.
  for (const struct of update.structs) {
    if (!(struct instanceof Y.Item)) continue;
    const { origin, rightOrigin } = struct;
    if (origin) border(origin.client, origin.clock + 1);
    if (rightOrigin) border(rightOrigin.client, rightOrigin.clock);
  }
  for (const [client, ranges] of deleted) {
    for (const { from, to } of ranges) {
      border(client, from);
      border(client, to);
    }
  }
  return cut;
}

/** True for an update that would nest too deep in `room` (or in an empty document), and for one no honest client writes. */
export function nestsTooDeep(update: Uint8Array, room?: Y.Doc): boolean {
  try {
    const places = placesIn(update, room);
    if (places.items.some((item) => holdsDeepJson(item) || (isType(item) && places.placeOf(item).depth > MAX_TYPE_DEPTH))) return true;
    return cutValues(places).size > 0;
  } catch {
    return true;
  }
}

/** nestsTooDeep for a message of the shared session. Only sync step 2 and an update carry content. */
export function frameNestsTooDeep(raw: ArrayBuffer | Uint8Array, room: Y.Doc | undefined): boolean {
  try {
    const decoder = decoding.createDecoder(raw instanceof Uint8Array ? raw : new Uint8Array(raw));
    if (decoding.readVarUint(decoder) !== 0 || decoding.readVarUint(decoder) === 0) return false;
    return nestsTooDeep(decoding.readVarUint8Array(decoder), room);
  } catch {
    return true;
  }
}

/**
 * A stored state without what lies too deep. Every other struct keeps its identity, and the state vector stays the same:
 * a tab that comes back with its own copy finds its history, where a room filled anew from the file would double it.
 */
export function withoutDeepTypes(state: Uint8Array): Uint8Array {
  const places = placesIn(state);
  const { update, items, placeOf } = places;
  const cut = cutValues(places);
  const instead = new Map<unknown, Y.Item | Y.GC>();
  for (const item of items) {
    const { depth } = placeOf(item);
    if (depth > MAX_TYPE_DEPTH + 1 || (isType(item) && depth > MAX_TYPE_DEPTH)) instead.set(item, new Y.GC(item.id, item.length));
    else if (holdsDeepJson(item) || cut.has(item)) {
      instead.set(item, new Y.Item(item.id, null, item.origin, null, item.rightOrigin, item.parent, item.parentSub, new Y.ContentDeleted(item.length)));
    }
  }
  const encoder = new Y.UpdateEncoderV1();
  const rest = encoder.restEncoder;
  const blocks = new Map<number, typeof update.structs>();
  for (const struct of update.structs) {
    const block = blocks.get(struct.id.client);
    if (block) block.push(struct);
    else blocks.set(struct.id.client, [struct]);
  }
  encoding.writeVarUint(rest, blocks.size);
  for (const [client, structs] of blocks) {
    encoding.writeVarUint(rest, structs.length);
    encoder.writeClient(client);
    encoding.writeVarUint(rest, structs[0].id.clock);
    for (const struct of structs) ((instead.get(struct) ?? struct) as Y.Item).write(encoder, 0);
  }
  const deletes = update.ds.clients;
  encoding.writeVarUint(rest, deletes.size);
  for (const [client, ranges] of deletes) {
    encoding.writeVarUint(rest, client);
    encoding.writeVarUint(rest, ranges.length);
    for (const { clock, len } of ranges) {
      encoding.writeVarUint(rest, clock);
      encoding.writeVarUint(rest, len);
    }
  }
  return encoder.toUint8Array();
}
