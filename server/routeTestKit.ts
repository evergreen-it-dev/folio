/** Shared setup of route tests: the protected routes and /files as server/index.ts mounts them, a /collab server, and people with session cookies. */
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import * as fastifyCookieModule from '@fastify/cookie';
import * as fastifyMultipartModule from '@fastify/multipart';
import Fastify from 'fastify';
import { WebSocket as WS } from 'ws';
import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';
import type { PageMeta, User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import * as collab from './collab.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerFileRoutes } from './fileAccess.js';
import * as gitSync from './gitSync.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import * as storage from './storage.js';
import { __setTrashRootForTests } from './trash/paths.js';

export interface Person {
  user: User;
  cookie: string;
  /** Sent instead of the cookie: an agent of this person. */
  bearer?: string;
}

export async function routeKit() {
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
    async person(name: string): Promise<Person> {
      const user = await authStore.createUser({ email: `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`, name, passwordHash: 'x', isAdmin: false });
      return { user, cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}` };
    },
    /** Status and parsed body (the text when it is not JSON). */
    async call(who: Person, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object): Promise<{ status: number; body: any; text: string }> {
      const res = await app.inject({ method, url, headers: who.bearer ? { authorization: `Bearer ${who.bearer}` } : { cookie: who.cookie }, ...(payload ? { payload } : {}) });
      let body: unknown = res.body;
      try {
        body = res.json();
      } catch {
        // a file
      }
      return { status: res.statusCode, body, text: res.body };
    },
    /** As `call`, for a step of the setup: anything but a 2xx is an error of the test. */
    async ok(who: Person, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object): Promise<any> {
      const res = await kit.call(who, method, url, payload);
      if (res.status >= 300) throw new Error(`${method} ${url}: ${res.status} ${res.text}`);
      return res.body;
    },
    async upload(who: Person, url: string, fields: Record<string, string>, filename: string, content: string): Promise<{ status: number; body: any }> {
      const b = 'folio-test-boundary';
      const parts = Object.entries(fields).map(([k, v]) => `--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`);
      const payload = `${parts.join('')}--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n${content}\r\n--${b}--\r\n`;
      const res = await app.inject({ method: 'POST', url, payload, headers: { cookie: who.cookie, 'content-type': `multipart/form-data; boundary=${b}` } });
      return { status: res.statusCode, body: res.json() };
    },
    /** A space that keeps its uploads in the repository, administered by `admin`. */
    async space(admin: Person, editors: Person[] = []): Promise<string> {
      const { slug } = await kit.ok(admin, 'POST', '/api/spaces', { name: `Kit ${spaces.length} ${Date.now()} ${Math.random().toString(36).slice(2, 7)}` });
      await kit.adopt(slug, admin, editors);
      await kit.ok(admin, 'PUT', `/api/spaces/${slug}/asset-mode`, { assetMode: 'repo' });
      return slug;
    },
    /** Members and clean-up of a space made another way (a connected repository). */
    async adopt(slug: string, admin: Person, editors: Person[] = []): Promise<void> {
      spaces.push(slug);
      await authStore.setMembership(slug, admin.user.id, 'admin');
      for (const editor of editors) await authStore.setMembership(slug, editor.user.id, 'editor');
    },
    async page(who: Person, space: string, title: string, options: { parentPath?: string; id?: string; markdown?: string } = {}): Promise<PageMeta> {
      const meta: PageMeta = await kit.ok(who, 'POST', '/api/pages', { space, parentPath: options.parentPath ?? '', title, kind: 'doc', ...(options.id ? { id: options.id } : {}) });
      if (options.markdown) await kit.ok(who, 'PUT', `/api/pages/${meta.id}`, { markdown: options.markdown });
      return meta;
    },
    /** `who` makes a page with a chosen id. False when the server refuses the id as taken, which is a correct answer too. */
    async takeId(who: Person, space: string, id: string): Promise<boolean> {
      const res = await kit.call(who, 'POST', '/api/pages', { space, parentPath: '', title: 'Notes', kind: 'doc', id });
      if (res.status !== 201 && res.status !== 409) throw new Error(`taking ${id}: ${res.status} ${res.text}`);
      return res.status === 201;
    },
    restrict: (who: Person, pageId: string): Promise<unknown> => kit.ok(who, 'PUT', `/api/pages/${pageId}/access`, { visibility: 'restricted', grants: [] }),
    async trashItemOf(who: Person, space: string, pageId: string): Promise<string> {
      const list = await kit.ok(who, 'GET', `/api/trash?space=${space}`);
      const item = list.items.find((i: { pageId: string | null }) => i.pageId === pageId);
      if (!item) throw new Error(`no trash item for ${pageId}`);
      return item.id;
    },
    /** Puts a file into the working tree the way a git pull or a vault does: no upload, no record. */
    async arrive(space: string, relPath: string, content: string): Promise<void> {
      const abs = path.join(storage.getSpaceDir(space), relPath);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content);
      await storage.scanSpace(space);
    },
    file: (who: Person, space: string, relPath: string) => kit.call(who, 'GET', `/files/${space}/${relPath}`),
    /** Joins the live document of a page as a browser tab does. Undefined when the upgrade is refused. */
    async join(who: Person, pageId: string): Promise<{ text(): string; type(addition: string): void; leave(): void } | undefined> {
      const headers = { Cookie: who.cookie };
      let refused = false;
      const Socket = class extends WS {
        constructor(url: string, protocols?: string | string[]) {
          super(url, protocols, { headers });
          this.on('unexpected-response', () => {
            refused = true;
          });
          this.on('error', () => {});
        }
      } as unknown as typeof globalThis.WebSocket;
      const ydoc = new Y.Doc();
      const provider = new WebsocketProvider(`ws://127.0.0.1:${port}/collab`, pageId, ydoc, { WebSocketPolyfill: Socket, disableBc: true });
      for (let i = 0; !provider.synced && !refused; i++) {
        if (i > 400) throw new Error('the live document did not sync');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (refused) {
        provider.destroy();
        return undefined;
      }
      const text = ydoc.getText('content');
      return { text: () => text.toString(), type: (addition) => text.insert(text.length, addition), leave: () => provider.destroy() };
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
    query,
  };
  return kit;
}
