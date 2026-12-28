/**
 * What one request about a whiteboard may cost the server. The scene, its labels and the list of operations come from the
 * caller and are worked through on the event loop, so their size has to be bounded by more than the size of the request.
 *
 * Real server process with a 512 MB heap. The guest has nothing but an edit link of one board; the token belongs to an
 * ordinary account in a space of its own. A refusal is as good an answer as a result: these tests ask that the server
 * answers in time and keeps running.
 */
import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';
import { SESSION_COOKIE_NAME } from './auth/session.js';
import * as authStore from './auth/store.js';
import { applyBoardOps, type BoardOp } from './boardOps.js';
import { withBoardIndexes } from './boardOrder.js';
import { buildSceneFromSketch } from './boardSketch.js';
import { decodeScenePayload, encodeScenePayload, extractScenePayload, renderSceneSvg, textMetrics, type ExcalidrawElement, type ExcalidrawScene } from './confluenceWhiteboard.js';
import { setUpTestSchema } from './db/testSchema.js';
import { serverProcess } from './serverProcessKit.js';

const ANSWER_WITHIN_MS = 5_000;

type Element = Record<string, unknown>;
const shape = (i: number, extra: Element = {}): Element => ({
  id: `r${i}`, type: 'rectangle', x: i * 7 + 1, y: i * 3 + 1, width: 100, height: 60, opacity: 100, version: 1, versionNonce: 1, isDeleted: false, ...extra,
});
const shapes = (count: number, first: Element = {}): Element[] => Array.from({ length: count }, (_, i) => shape(i, i === 0 ? first : {}));

/** A board file whose embedded scene is this JSON text. */
function boardSvg(sceneJson: string): string {
  const wrapper = JSON.stringify({ version: '1', encoding: 'bstring', compressed: true, encoded: deflateSync(sceneJson).toString('latin1') });
  return `<svg xmlns="http://www.w3.org/2000/svg"><metadata><!-- payload-start -->${Buffer.from(wrapper, 'latin1').toString('base64')}<!-- payload-end --></metadata></svg>`;
}

const scene = (elements: Element[], files: Record<string, unknown> = {}): ExcalidrawScene => ({
  type: 'excalidraw', version: 2, source: 'test', elements: elements as unknown as ExcalidrawElement[], appState: {}, files,
});

/** Fails when `work` takes a second: each of these takes many times that, or never ends, when it is quadratic. */
function inTime(work: () => unknown): void {
  const started = performance.now();
  work();
  expect(performance.now() - started).toBeLessThan(1_000);
}

describe('the limits of a packed scene', () => {
  const decode = (json: string) => decodeScenePayload(extractScenePayload(boardSvg(json))!);

  it.each([
    ['one long text', `{"elements":[],"x":"${'a'.repeat(40 * 1024 * 1024)}"}`, /too large/],
    ['objects without content', `{"elements":[],"x":[${'{},'.repeat(1_100_000)}{}]}`, /too large/],
    ['line breaks', JSON.stringify({ elements: [shape(0, { type: 'text', text: '\n'.repeat(600_000) })] }), /too large/],
    ['elements', `{"elements":[${'{"id":"a"},'.repeat(110_000)}{"id":"a"}]}`, /too large/],
  ])('refuses too much of: %s', (_name, json, message) => {
    expect(() => decode(json)).toThrow(message);
  });

  it('takes a large board, and pictures of any size', () => {
    const elements = Array.from({ length: 20_000 }, (_, i) => shape(i, { groupIds: [], strokeColor: '#1e1e1e', text: `Card ${i}, "quoted"\nand more` }));
    expect(decodeScenePayload(encodeScenePayload(scene(elements))).elements).toHaveLength(20_000);
    const dataURL = `data:image/png;base64,${randomBytes(27 * 1024 * 1024).toString('base64')}`;
    expect(dataURL.length).toBeGreaterThan(36 * 1024 * 1024);
    const files = decodeScenePayload(encodeScenePayload(scene(shapes(1), { f: { dataURL } }))).files as Record<string, { dataURL: string }>;
    expect(files.f.dataURL === dataURL).toBe(true);
  }, 30_000);
});

describe('work on a board grows with the board', () => {
  it('gives a scene new z-order keys, in the order of its list, when a key has no successor', () => {
    const keys = (first: string) => withBoardIndexes(scene([shape(0, { index: first }), shape(1), shape(2)]).elements).map((e) => e.index);
    expect(keys('b00')).toEqual(['b00', 'b01', 'b02']);
    expect(keys('!')).toEqual(['a0', 'a1', 'a2']);
    expect(keys('z'.repeat(27))).toEqual(['a0', 'a1', 'a2']);
  });

  it.each([
    ['short words on one wide line', 'a '.repeat(12_000), 1e9],
    ['one word in a very narrow shape', 'a'.repeat(50_000), 12],
    ['one word over two lines', 'a'.repeat(50_000), 250_000],
    ['tabs in front of a word', `${'\t'.repeat(50_000)}x`, 500],
  ])('wraps a label in linear time: %s', (_name, label, width) => {
    inTime(() => textMetrics(label, 16, width));
  });

  it('breaks lines where it did: after a space, a slash or a hyphen, and inside a word that is too long', () => {
    expect(textMetrics('Incident/Problem/ SLA-project a\n\n b\nDonaudampfschifffahrt a', 16, 120).text.split('\n')).toEqual(
      ['Incident/', 'Problem/ SLA-', 'project a', '', ' b', 'Donaudampfsch', 'ifffahrt a'],
    );
  });

  it('cuts a clipped label that is far too wide without measuring it again for every character', () => {
    const node = { id: 'a', type: 'rectangle' as const, x: 0, y: 0, w: 10, h: 30, overflow: 'clip' as const, label: `${'a'.repeat(20_000)}\nb` };
    inTime(() => buildSceneFromSketch({ nodes: [node], edges: [] }));
    const cut = buildSceneFromSketch({ nodes: [{ ...node, w: 60, label: 'Some words here' }], edges: [] });
    expect(cut.elements[1].text).toBe('Som…');
  });

  it('binds many connections to one shape without copying the list for each', () => {
    const nodes = ['a', 'b'].map((id) => ({ id, type: 'rectangle' as const, x: 0, y: 0 }));
    let built!: ExcalidrawScene;
    inTime(() => (built = buildSceneFromSketch({ nodes, edges: Array(20_000).fill({ from: 'a', to: 'b' }) })));
    expect(built.elements.slice(0, 2).map((e) => e.boundElements?.length)).toEqual([20_000, 20_000]);
    inTime(() => buildSceneFromSketch({ nodes, edges: Array(20_000).fill({ from: 'b', to: 'a' }) }));
  });

  const labelled = (label: string) => buildSceneFromSketch({ nodes: [{ id: 'a', type: 'rectangle', x: 1, y: 1, label }], edges: [] });
  const connected = buildSceneFromSketch({ nodes: ['a', 'b'].map((id) => ({ id, type: 'rectangle' as const, x: 0, y: 0 })), edges: Array(1_000).fill({ from: 'a', to: 'b' }) });
  const longArrow = shape(0, { type: 'arrow', points: Array.from({ length: 100_000 }, (_, i) => [i, i]) });
  const arrow = (id: string, extra: Element = {}) => shape(0, { id, type: 'arrow', points: [[0, 0], [1, 1]], startBinding: { elementId: 'r0' }, endBinding: { elementId: 'r1' }, ...extra });
  const texts = (count: number) => Array.from({ length: count }, (_, i) => shape(i, { id: `t${i}`, type: 'text', text: 'a' }));
  it.each<[string, ExcalidrawScene, BoardOp[]]>([
    ['many operations', scene(shapes(1_000)), Array(12_000).fill({ op: 'align', ids: ['r0'], edge: 'left' })],
    ['many arrows to reroute for each', connected, Array(1_500).fill({ op: 'move', ids: ['a'], dx: 1, dy: 1 })],
    ['an arrow with very many points', scene([longArrow]), Array(150).fill({ op: 'move', ids: ['r0'], dx: 1, dy: 1 })],
    ['many operations next to a list with a negative length', scene([...shapes(1_000), shape(0, { id: 'x', points: { length: -1e9 } })]), Array(12_000).fill({ op: 'snap' })],
    ['many operations next to a label that is not a text', scene([...shapes(1_000, { boundElements: [{ id: 't', type: 'text' }] }), shape(0, { id: 't', type: 'text', containerId: 'r0', originalText: { length: 'x' } })]), Array(12_000).fill({ op: 'align', ids: ['r0'], edge: 'left' })],
    ['a long label wrapped by each', labelled('a '.repeat(100_000)), Array(100).fill({ op: 'snap' })],
    ['a long label named many times', labelled('a '.repeat(5_000)), [{ op: 'resize', ids: Array(2_000).fill('a'), w: 300 }]],
    ['free texts next to many shapes', scene([...shapes(3_300), ...texts(3_300)]), [{ op: 'auto_layout' }]],
    ['free texts next to one shape named many times', scene([...shapes(1), ...texts(1_000)]), [{ op: 'auto_layout', ids: Array(12_000).fill('r0') }]],
    ['a shape with many connections named many times', scene([shape(0, { boundElements: Array(20_000).fill({ id: 'r0', type: 'arrow' }) })]), [{ op: 'resize', ids: Array(1_000).fill('r0'), w: 90 }]],
  ])('refuses a call to board_ops that costs too much: %s', (_name, board, ops) => {
    expect(() => applyBoardOps(board, ops)).toThrow(/too much work for one call/);
  });

  it('lays out a shape once, however many times it is named', () => {
    const board = scene([...shapes(3), ...Array.from({ length: 5_000 }, (_, i) => arrow(`a${i}`)), arrow('b', { startBinding: { elementId: 'r1' }, endBinding: { elementId: 'r2' } })]);
    const layout = (ids: string[]) => applyBoardOps(board, [{ op: 'auto_layout', ids }]);
    const many = ['r0', ...Array(12_000).fill('r1'), 'r2'];
    inTime(() => layout(many));
    const place = (made: ReturnType<typeof layout>) => made.scene.elements.slice(0, 3).map((e) => [e.x, e.y]);
    expect(place(layout(many))).toEqual(place(layout(['r0', 'r1', 'r2'])));
  });

  it('draws a limited number of lines and of copies of one picture, and keeps all of it in the file', () => {
    const lines = renderSceneSvg(scene([shape(0, { type: 'text', text: '\n'.repeat(70_000) }), shape(1, { type: 'text', text: '\n'.repeat(70_000) })]));
    expect(lines.split('<tspan').length - 1).toBe(100_000);
    expect(decodeScenePayload(extractScenePayload(lines)!).elements.map((e) => e.text?.length)).toEqual([70_000, 70_000]);

    const files = { a: { dataURL: `data:image/png;base64,${'A'.repeat(1024 * 1024)}` }, b: { dataURL: 'data:image/png;base64,BBBB' } };
    const image = (i: number, fileId: string) => shape(i, { type: 'image', fileId });
    const pictures = renderSceneSvg(scene([...Array.from({ length: 200 }, (_, i) => image(i, 'a')), image(200, 'b')], files));
    expect(pictures.split('<image').length - 1).toBe(33); // 32 that fit the limit (the first of them is free), and the other picture
    expect(pictures).toContain('BBBB');
    // Counted as written: an apostrophe takes six characters.
    const quoted = { a: { dataURL: `data:image/svg+xml,\u6f22${"'".repeat(1024 * 1024)}` } };
    expect(renderSceneSvg(scene(Array.from({ length: 60 }, (_, i) => image(i, 'a')), quoted)).split('<image').length - 1).toBe(6);

    const label = (i: number) => shape(i, { id: `t${i}`, type: 'text', containerId: 'a', text: 'x' });
    const background = { ...scene([arrow('a'), ...Array.from({ length: 100 }, (_, i) => label(i))]), appState: { viewBackgroundColor: 'b'.repeat(100_000) } };
    expect(renderSceneSvg(background).length).toBeLessThan(500_000);
  });

  it('runs a long but reasonable list of operations on a large board', () => {
    const board = scene([...shapes(1_000), ...texts(1_000)]);
    expect(applyBoardOps(board, [{ op: 'auto_layout' }, ...Array(200).fill({ op: 'snap' })]).summary.split('\n')).toHaveLength(201);
  });
});

describe('one whiteboard request cannot hold or end the server', () => {
  let teardownSchema: (() => Promise<void>) | undefined;
  let server: Awaited<ReturnType<typeof serverProcess>> | undefined;
  let space: string;
  let owner: Record<string, string>;
  let writer: Record<string, string>;
  let reader: Record<string, string>;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const user = await authStore.createUser({ email: `board-cost-${Date.now()}@example.com`, name: 'Owner', passwordHash: 'x', isAdmin: false });
    const bearer = async (scopes: Parameters<typeof authStore.createApiToken>[2]) => ({
      authorization: `Bearer ${(await authStore.createApiToken(user.id, 'agent', scopes)).token}`,
      accept: 'application/json, text/event-stream',
    });
    owner = { cookie: `${SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}` };
    writer = await bearer(['read', 'write']);
    reader = await bearer(['read']);
    server = await serverProcess({ heapMb: 512 });
    await server.ensure();
    space = JSON.parse((await server.request('POST', '/api/spaces', owner, { name: `Board cost ${Date.now()}` })).text).slug;
  }, 120_000);

  beforeEach(() => server!.ensure(), 90_000);

  afterAll(async () => {
    await server?.close();
    await teardownSchema?.();
  }, 60_000);

  async function tool(name: string, args: Record<string, unknown>, headers = writer): Promise<{ isError?: boolean; content: { text: string }[] }> {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
    const res = await server!.request('POST', '/mcp', headers, body, ANSWER_WITHIN_MS);
    expect(res.status, res.text.slice(0, 300)).toBe(200);
    return JSON.parse(/^data: (.*)$/m.exec(res.text)![1]).result;
  }

  async function createBoard(content: Record<string, unknown>): Promise<string> {
    const made = await tool('create_board', { space, parentPath: '', title: 'Drawing', ...content });
    expect(made.isError, made.content[0].text.slice(0, 300)).toBeFalsy();
    return JSON.parse(made.content[0].text).id;
  }

  async function sharedBoard(mode: 'edit' | 'view' = 'edit'): Promise<{ id: string; link: string }> {
    const id = await createBoard({ scene: { elements: shapes(1) } });
    const share = await server!.request('POST', `/api/pages/${id}/shares`, owner, { mode });
    expect(share.status, share.text).toBe(201);
    return { id, link: JSON.parse(share.text).url.split('/').pop() };
  }

  const guestSaves = (link: string, sceneJson: string) => server!.request('PUT', `/api/share/${link}/board`, {}, { svg: boardSvg(sceneJson) }, ANSWER_WITHIN_MS);

  /** Opens the board the way the editor does and leaves once the server had time to load it. */
  async function guestOpens(id: string, link: string): Promise<void> {
    const socket = new WebSocket(`${server!.baseUrl().replace(/^http/, 'ws')}/collab/${id}?share=${link}`);
    await new Promise<void>((resolve) => {
      const done = setTimeout(resolve, 3_000);
      for (const event of ['message', 'close', 'error']) socket.once(event, () => (clearTimeout(done), resolve()));
    });
    socket.terminate();
  }

  const stillServing = async () => expect((await server!.request('GET', '/healthz', {}, undefined, ANSWER_WITHIN_MS)).status).toBe(200);

  it('ordinary boards: a guest saves and opens one, a token lays one out, and neither gets more than its rights', async () => {
    const edit = await sharedBoard();
    expect((await guestSaves(edit.link, JSON.stringify({ elements: shapes(100) }))).status).toBe(200);
    await guestOpens(edit.id, edit.link);
    await stillServing();
    const view = await sharedBoard('view');
    expect((await guestSaves(view.link, JSON.stringify({ elements: shapes(100) }))).status).toBe(404);

    const id = await createBoard({ sketch: { nodes: [{ id: 'a', type: 'rectangle', x: 3, y: 0, label: 'A few words' }], edges: [] } });
    expect((await tool('board_ops', { id, ops: [{ op: 'snap' }, { op: 'auto_layout' }] })).isError).toBeFalsy();
    expect((await tool('board_ops', { id, ops: [{ op: 'snap' }] }, reader)).isError).toBe(true);
  }, 30_000);

  it.each([
    ['400 times auto_layout with free texts', 400, { op: 'auto_layout' }],
    ['300,000 times snap', 300_000, { op: 'snap' }],
  ])('a long list of board operations is refused or done in time: %s', async (_name, count, op) => {
    const texts = Array.from({ length: 1000 }, (_, i) => shape(i, { id: `t${i}`, type: 'text', text: 'a', fontSize: 16 }));
    const id = await createBoard({ scene: { elements: [...shapes(1000), ...texts] } });
    expect((await tool('board_ops', { id, ops: [op] })).isError).toBeFalsy();
    await tool('board_ops', { id, ops: Array(count).fill(op) });
  }, 30_000);

  it.each([
    ['many short words on one line', 'a '.repeat(30_000), 1e9],
    ['one word over two lines', 'a'.repeat(60_000), 300_000],
  ])('wrapping a long label takes time in proportion to its length: %s', async (_name, label, w) => {
    const sketch = (width?: number) => ({ nodes: [{ id: 'a', type: 'rectangle', x: 0, y: 0, w: width, h: 80, label }], edges: [] });
    await tool('create_board', { space, parentPath: '', title: 'Narrow', sketch: sketch() });
    await tool('create_board', { space, parentPath: '', title: 'Wide', sketch: sketch(w) });
  }, 30_000);

  it('a long z-order key is not copied into every element after it', async () => {
    await tool('create_board', { space, parentPath: '', title: 'Keys', scene: { elements: shapes(5000, { index: '!'.repeat(300_000) }) } });
    await stillServing();
  }, 30_000);

  it.each([
    ['a long key that is not well formed', '!'.repeat(300_000), 5_000],
    ['a short key that is not well formed', '!', 40_000],
    ['the largest key there is', 'z'.repeat(27), 40_000],
  ])('a board stored by a guest does not end the server when it is opened: %s', async (_name, index, count) => {
    const { id, link } = await sharedBoard();
    const saved = await guestSaves(link, JSON.stringify({ elements: shapes(count, { index }) }));
    expect([200, 400]).toContain(saved.status);
    await guestOpens(id, link);
    await stillServing();
  }, 30_000);

  it('many operations hidden behind a list with a negative length are refused', async () => {
    const id = await createBoard({ scene: { elements: [...shapes(1000), shape(0, { id: 'x', points: { length: -1e9 } })] } });
    const refused = await tool('board_ops', { id, ops: Array(300_000).fill({ op: 'snap' }) });
    expect(refused.content[0].text).toContain('too much work');
  }, 30_000);

  it('naming one shape many times does not multiply the work of auto_layout', async () => {
    const arrows = Array.from({ length: 20_000 }, (_, i) => shape(i, { id: `a${i}`, type: 'arrow', points: [[0, 0], [1, 1]], startBinding: { elementId: 'r0' }, endBinding: { elementId: 'r1' } }));
    const id = await createBoard({ scene: { elements: [...shapes(2), ...arrows] } });
    expect((await tool('board_ops', { id, ops: [{ op: 'auto_layout', ids: ['r0', ...Array(50_000).fill('r1')] }] })).isError).toBeFalsy();
  }, 30_000);

  it('millions of line breaks in one text do not fill the memory when the board is drawn: create_board', async () => {
    await tool('create_board', { space, parentPath: '', title: 'Lines', scene: { elements: [shape(0, { type: 'text', text: '\n'.repeat(5_000_000), fontSize: 16 })] } });
    await stillServing();
  }, 30_000);

  it.each<[string, Element[], Record<string, unknown>]>([
    ['line breaks in one text', [shape(0, { id: 'lines', type: 'text', text: '\n'.repeat(5_000_000), fontSize: 16 })], {}],
    ['copies of one picture full of characters to escape', Array.from({ length: 60 }, (_, i) => shape(i, { id: `q${i}`, type: 'image', fileId: 'f' })), { f: { dataURL: `data:image/svg+xml,\u6f22${"'".repeat(1024 * 1024)}` } }],
    ['copies of one picture', Array.from({ length: 5_000 }, (_, i) => shape(i, { id: `p${i}`, type: 'image', fileId: 'f' })), { f: { dataURL: `data:image/png;base64,${'A'.repeat(100_000)}` } }],
  ])('what a guest draws in an open board does not fill the memory when it is saved: %s', async (_name, elements, files) => {
    const { id, link } = await sharedBoard();
    const socket = new WebSocket(`${server!.baseUrl().replace(/^http/, 'ws')}/collab/${id}?share=${link}`);
    await new Promise((resolve, reject) => (socket.once('message', resolve), socket.once('error', reject)));
    const drawn = new Y.Doc();
    for (const el of elements) drawn.getMap('elements').set(el.id as string, el);
    for (const [fid, file] of Object.entries(files)) drawn.getMap('files').set(fid, file);
    const frame = encoding.createEncoder();
    encoding.writeVarUint(frame, 0); // sync
    encoding.writeVarUint(frame, 2); // update
    encoding.writeVarUint8Array(frame, Y.encodeStateAsUpdate(drawn));
    socket.send(encoding.toUint8Array(frame));
    // The room saves by itself after a pause, and draws the picture then.
    const saved = async () => (await server!.request('GET', `/api/share/${link}`, {}, undefined, 20_000)).text.length > 1_000_000;
    while (!(await saved())) await new Promise((resolve) => setTimeout(resolve, 200));
    socket.terminate();
    await guestOpens(id, link);
    await stillServing();
  }, 30_000);

  it.each([
    ['150 MB', 50_000_000],
    ['30 MB', 10_000_000],
  ])('a small save that unpacks to a very large scene is refused before it fills the memory: %s', async (_name, count) => {
    const { link } = await sharedBoard();
    const packed = `{"elements":[${'{},'.repeat(count)}{}]}`;
    expect(JSON.stringify({ svg: boardSvg(packed) }).length).toBeLessThan(1024 * 1024);
    expect((await guestSaves(link, packed)).status).toBe(400);
    expect((await server!.request('PUT', `/api/share/${link}/board?force=1`, {}, { svg: boardSvg(packed) }, ANSWER_WITHIN_MS)).status).toBe(400);
    await stillServing();
  }, 30_000);
});
