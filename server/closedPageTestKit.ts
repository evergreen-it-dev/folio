/** Shared setup of the closed-page tests: the routes as server/index.ts mounts them, a /collab server, MCP, and people with session cookies. */
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import * as fastifyCookieModule from '@fastify/cookie';
import * as fastifyMultipartModule from '@fastify/multipart';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import Fastify from 'fastify';
import * as encoding from 'lib0/encoding';
import { WebSocket as WS } from 'ws';
import * as syncProtocol from 'y-protocols/sync';
import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';
import type { PageMeta, User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import * as collab from './collab.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerPublicExportRoutes } from './export/routes.js';
import { registerFileRoutes } from './fileAccess.js';
import { adoptionSettled } from './fileAdoption.js';
import { registerPublicFormRoutes } from './forms/routes.js';
import * as gitSync from './gitSync.js';
import { buildFolioMcpServer } from './mcp.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import { registerPublicSiteRoutes } from './publicSiteRoutes.js';
import { registerPublicShareRoutes } from './routes.js';
import * as storage from './storage.js';

export interface Person {
  user: User;
  cookie: string;
}
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export async function until(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; !(await check()); i++) {
    if (i > 400) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export async function closedPageKit() {
  const teardown = await setUpTestSchema();
  const spaces: string[] = [];
  const providers: WebsocketProvider[] = [];

  const app = Fastify();
  app.decorateRequest('authUser', null);
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
  });
  await app.register(fastifyCookieModule.default);
  await app.register(fastifyMultipartModule.default);
  registerPublicShareRoutes(app);
  registerPublicExportRoutes(app);
  registerPublicFormRoutes(app);
  registerPublicSiteRoutes(app);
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
      if (markdown) await kit.write(who, meta, markdown);
      return meta;
    },
    write: (who: Person, page: PageMeta, markdown: string): Promise<unknown> => kit.ok(who, 'PUT', `/api/pages/${page.id}`, { markdown: `# ${page.title}\n\n${markdown}\n` }),
    restrict: (who: Person, pageId: string): Promise<unknown> => kit.ok(who, 'PUT', `/api/pages/${pageId}/access`, { visibility: 'restricted', grants: [] }),
    publish: (space: string): Promise<unknown> => authStore.setSpaceVisibility(space, 'public'),
    /** The token of a new link to a page. */
    share: async (who: Person, pageId: string, mode: 'view' | 'edit'): Promise<string> => (await kit.ok(who, 'POST', `/api/pages/${pageId}/shares`, { mode })).url.split('/share/')[1],
    /** Puts files into the working tree the way a folder dropped into data/repos does: no upload, no record. */
    async arrive(space: string, files: Record<string, string>): Promise<void> {
      for (const [relPath, content] of Object.entries(files)) {
        const abs = path.join(storage.getSpaceDir(space), relPath);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, content);
      }
      await storage.scanSpace(space);
    },
    async upload(who: Person, space: string, route: 'assets' | 'file', name: string, content: string, pageId?: string): Promise<{ id: string; path: string }> {
      const boundary = 'folio-test-boundary';
      const field = pageId ? `--${boundary}\r\nContent-Disposition: form-data; name="pageId"\r\n\r\n${pageId}\r\n` : '';
      const res = await app.inject({
        method: 'POST',
        url: `/api/spaces/${space}/${route}`,
        headers: { cookie: who.cookie, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: `${field}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n${content}\r\n--${boundary}--\r\n`,
      });
      if (res.statusCode !== 201) throw new Error(`upload: ${res.statusCode} ${res.body}`);
      return res.json();
    },
    file: (who: Person | undefined, space: string, relPath: string, share?: string) => kit.call(who, 'GET', `/files/${space}/${relPath}${share ? `?share=${share}` : ''}`),
    listed: async (who: Person, space: string): Promise<string[]> => (await kit.ok(who, 'GET', `/api/spaces/${space}/files`)).files.map((f: { path: string }) => f.path),
    /** Opens the live document of a page with nothing but a link, or as `who`. */
    async join(pageId: string, by: { share: string } | { who: Person }) {
      const doc = new Y.Doc();
      class Socket extends WS {
        constructor(url: string, protocols?: string[]) {
          super(url, protocols, 'who' in by ? { headers: { cookie: by.who.cookie } } : {});
        }
      }
      const provider = new WebsocketProvider(`ws://127.0.0.1:${port}/collab`, pageId, doc, {
        WebSocketPolyfill: Socket as unknown as typeof globalThis.WebSocket,
        disableBc: true,
        params: { tableOrder: 'rank', ...('share' in by ? { share: by.share } : {}) },
      });
      providers.push(provider);
      await until('the live document did not sync', () => provider.synced);
      const text = doc.getText('content');
      return {
        doc,
        /** Types at the end of the page; back once the server has the text. */
        async type(addition: string): Promise<void> {
          text.insert(text.length, `\n${addition}\n`);
          await until('the server did not get the text', () => !!collab.getLiveText(pageId)?.includes(addition));
        },
        /** Puts `to` in the place of `from`; back once the server has the text. */
        async replace(from: string, to: string): Promise<void> {
          const at = text.toString().indexOf(from);
          if (at === -1) throw new Error(`not in the page: ${from}`);
          text.delete(at, from.length);
          text.insert(at, to);
          await until('the server did not get the change', () => collab.getLiveText(pageId) === text.toString());
        },
        save: () => collab.flushDoc(pageId),
        /** Sends one update as it is, whatever this client's own document says. */
        send(update: Uint8Array): void {
          const encoder = encoding.createEncoder();
          encoding.writeVarUint(encoder, 0);
          syncProtocol.writeUpdate(encoder, update);
          provider.ws!.send(encoding.toUint8Array(encoder));
        },
        async leave(): Promise<void> {
          provider.destroy();
          await until('the server did not notice', () => !collab.isDocLive(pageId) || !provider.wsconnected);
          await collab.roomSettled(pageId);
        },
      };
    },
    /** Types at the end of a page as the guest of an edit link, and leaves once it is saved. */
    async typeAsGuest(pageId: string, share: string, addition: string): Promise<void> {
      const guest = await kit.join(pageId, { share });
      try {
        await guest.type(addition);
        await guest.save();
      } finally {
        await guest.leave();
      }
    },
    async close(): Promise<void> {
      for (const provider of providers) provider.destroy(); // a failed test leaves its room open
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await app.close();
      await adoptionSettled();
      await gitSync.flushAllPendingSyncs();
      for (const slug of spaces) await deleteTestSpace(slug).catch(() => {});
      await teardown();
    },
  };
  return kit;
}
