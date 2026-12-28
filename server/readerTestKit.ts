/** Shared set-up of the tests that ask as people with different rights: the routes as server/index.ts mounts them, a /collab server, MCP, and people with session cookies. */
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import * as fastifyCookieModule from '@fastify/cookie';
import * as fastifyMultipartModule from '@fastify/multipart';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import Fastify from 'fastify';
import { WebSocket as WS } from 'ws';
import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';
import type { PageMeta, User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import * as collab from './collab.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerFileRoutes } from './fileAccess.js';
import * as gitSync from './gitSync.js';
import { buildFolioMcpServer } from './mcp.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import * as storage from './storage.js';
import { __setTrashRootForTests } from './trash/paths.js';

export interface Person {
  user: User;
  cookie: string;
}
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export async function readerKit() {
  const teardown = await setUpTestSchema();
  await fs.mkdir(path.dirname(storage.REPOS_DIR), { recursive: true });
  const trashRoot = await fs.mkdtemp(path.join(path.dirname(storage.REPOS_DIR), '.trash-test-'));
  __setTrashRootForTests(trashRoot);
  const spaces: string[] = [];

  const app = Fastify();
  app.decorateRequest('authUser', null);
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
  });
  await app.register(fastifyCookieModule.default);
  await app.register(fastifyMultipartModule.default);
  await app.register(registerFileRoutes);
  await app.register(async (scope) => registerProtectedRoutes(scope, { skipBootBackfill: true }));
  await app.ready();
  collab.initCollab();
  const server = http.createServer();
  collab.attachToServer(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const kit = {
    async person(name: string, isAdmin = false): Promise<Person> {
      const user = await authStore.createUser({ email: `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`, name, passwordHash: 'x', isAdmin });
      return { user, cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}` };
    },
    /** Status and parsed body (the text when it is not JSON). `who` undefined: no session. */
    async call(who: Person | undefined, method: Method, url: string, payload?: object): Promise<{ status: number; body: any; text: string }> {
      const res = await app.inject({ method, url, headers: who ? { cookie: who.cookie } : {}, ...(payload ? { payload } : {}) });
      let body: unknown = res.body;
      try {
        body = res.json();
      } catch {
        // a file or Markdown
      }
      return { status: res.statusCode, body, text: res.body };
    },
    /** As `call`, for a step that has to work: anything but a 2xx is an error of the test. */
    async ok(who: Person | undefined, method: Method, url: string, payload?: object): Promise<any> {
      const res = await kit.call(who, method, url, payload);
      if (res.status >= 300) throw new Error(`${method} ${url}: ${res.status} ${res.text}`);
      return res.body;
    },
    /** What an MCP tool answers a read-only token of `who`. */
    async mcp(who: Person, name: string, args: Record<string, unknown> = {}): Promise<any> {
      const mcpServer = buildFolioMcpServer({ user: who.user, scopes: ['read'], tokenId: `test-${who.user.id}` });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test-client', version: '1.0.0' });
      await Promise.all([client.connect(clientTransport), mcpServer.connect(serverTransport)]);
      try {
        const result = await client.callTool({ name, arguments: args });
        const text = (result.content as Array<{ text?: string }>)[0]?.text ?? '';
        if (result.isError) throw new Error(`${name}: ${text}`);
        return JSON.parse(text);
      } finally {
        await client.close();
      }
    },
    /** A space that keeps its uploads in the repository, administered by `admin`. */
    async space(admin: Person, members: Array<[Person, 'editor' | 'viewer']> = []): Promise<string> {
      const { slug } = await kit.ok(admin, 'POST', '/api/spaces', { name: `Kit ${spaces.length} ${Date.now()} ${Math.random().toString(36).slice(2, 7)}` });
      spaces.push(slug);
      await authStore.setMembership(slug, admin.user.id, 'admin');
      for (const [member, role] of members) await authStore.setMembership(slug, member.user.id, role);
      await kit.ok(admin, 'PUT', `/api/spaces/${slug}/asset-mode`, { assetMode: 'repo' });
      return slug;
    },
    async page(who: Person, space: string, title: string, markdown = '', parentPath = ''): Promise<PageMeta> {
      const meta: PageMeta = await kit.ok(who, 'POST', '/api/pages', { space, parentPath, title, kind: 'doc' });
      if (markdown) await kit.ok(who, 'PUT', `/api/pages/${meta.id}`, { markdown: `# ${title}\n\n${markdown}\n` });
      return meta;
    },
    restrict: (who: Person, pageId: string): Promise<unknown> => kit.ok(who, 'PUT', `/api/pages/${pageId}/access`, { visibility: 'restricted', grants: [] }),
    /** Puts a file into the working tree the way a git pull or a vault does: no upload, no record. */
    async arrive(space: string, relPath: string, content: string): Promise<void> {
      const abs = path.join(storage.getSpaceDir(space), relPath);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content);
      await storage.scanSpace(space);
    },
    file: (who: Person | undefined, space: string, relPath: string, share?: string) => kit.call(who, 'GET', `/files/${space}/${relPath}${share ? `?share=${share}` : ''}`),
    listed: async (who: Person, space: string): Promise<string[]> => (await kit.ok(who, 'GET', `/api/spaces/${space}/files`)).files.map((f: { path: string }) => f.path),
    /** Types at the end of a page as the guest of an edit link, and leaves once the server has the text. */
    async typeAsGuest(pageId: string, share: string, addition: string): Promise<void> {
      const ydoc = new Y.Doc();
      const provider = new WebsocketProvider(`ws://127.0.0.1:${port}/collab`, pageId, ydoc, { WebSocketPolyfill: WS as unknown as typeof globalThis.WebSocket, disableBc: true, params: { share } });
      try {
        for (let i = 0; !provider.synced; i++) {
          if (i > 400) throw new Error('the live document did not sync');
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const text = ydoc.getText('content');
        text.insert(text.length, addition);
        for (let i = 0; !collab.getLiveText(pageId)?.includes(addition); i++) {
          if (i > 400) throw new Error('the server did not get the text');
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await collab.flushDoc(pageId);
      } finally {
        provider.destroy();
      }
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await app.close();
      await gitSync.flushAllPendingSyncs();
      for (const slug of spaces) await deleteTestSpace(slug).catch(() => {});
      __setTrashRootForTests(null);
      await fs.rm(trashRoot, { recursive: true, force: true });
      await teardown();
    },
  };
  return kit;
}
