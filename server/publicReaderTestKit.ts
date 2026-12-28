/**
 * Shared setup of the tests on what an anonymous reader receives (a visitor of a published space, a guest of a share
 * link): the public routes, /files, /art and the protected routes as server/index.ts mounts them, and a /collab server.
 */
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
import type { PageKind, PageMeta, SpacePublicSettings, User } from '../shared/contracts.js';
import { registerArtifactServeRoutes } from './artifact/serve.js';
import * as session from './auth/session.js';
import * as authStore from './auth/store.js';
import * as collab from './collab.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerPublicExportRoutes } from './export/routes.js';
import { registerFileRoutes } from './fileAccess.js';
import * as gitSync from './gitSync.js';
import { registerLinkPreviewImageRoute } from './linkPreviewImage.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import { registerPublicSiteRoutes } from './publicSiteRoutes.js';
import { registerPublicShareRoutes } from './routes.js';
import * as storage from './storage.js';
import { __setTrashRootForTests } from './trash/paths.js';

export interface Person {
  user: User;
  cookie: string;
}
/** Nobody: no session. */
export const ANONYMOUS = null;
type Caller = Person | typeof ANONYMOUS;
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface Room {
  doc: Y.Doc;
  leave(): void;
}

export async function publicReaderKit() {
  const teardown = await setUpTestSchema();
  await fs.mkdir(storage.REPOS_DIR, { recursive: true });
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
  registerPublicShareRoutes(app);
  registerPublicExportRoutes(app);
  registerPublicSiteRoutes(app);
  registerLinkPreviewImageRoute(app);
  await app.register(registerFileRoutes);
  registerArtifactServeRoutes(app);
  await app.register(async (scope) => registerProtectedRoutes(scope, { skipBootBackfill: true }));
  await app.ready();
  collab.initCollab();
  const server = http.createServer();
  collab.attachToServer(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const kit = {
    /** The address of the live document of a page, for a bare socket. */
    collabUrl: (pageId: string, query = ''): string => `ws://127.0.0.1:${port}/collab/${pageId}${query}`,
    async person(name: string): Promise<Person> {
      const user = await authStore.createUser({ email: `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com`, name, passwordHash: 'x', isAdmin: false });
      return { user, cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}` };
    },
    async call(who: Caller, method: Method, url: string, payload?: object) {
      const res = await app.inject({ method, url, headers: who ? { cookie: who.cookie } : {}, ...(payload ? { payload } : {}) });
      return { status: res.statusCode, text: res.body, bytes: res.rawPayload, json: <T = any>() => res.json() as T };
    },
    /** As `call`, for a step of the setup: anything but a 2xx is an error of the test. */
    async ok<T = any>(who: Caller, method: Method, url: string, payload?: object): Promise<T> {
      const res = await kit.call(who, method, url, payload);
      if (res.status >= 300) throw new Error(`${method} ${url}: ${res.status} ${res.text}`);
      return res.json<T>();
    },
    async space(owner: Person): Promise<string> {
      const { slug } = await kit.ok(owner, 'POST', '/api/spaces', { name: `Reader ${spaces.length} ${Date.now()} ${Math.random().toString(36).slice(2, 7)}` });
      spaces.push(slug);
      return slug;
    },
    page: (who: Person, space: string, title: string, kind: PageKind = 'doc', parentPath = ''): Promise<PageMeta> => kit.ok(who, 'POST', '/api/pages', { space, parentPath, title, kind }),
    async publish(owner: Person, space: string, settings: Partial<SpacePublicSettings> = {}): Promise<void> {
      await kit.ok(owner, 'PATCH', `/api/spaces/${space}`, { visibility: 'public' });
      await kit.ok(owner, 'PUT', `/api/spaces/${space}/public-settings`, { subdomain: null, domain: null, allowDownload: false, allowAssistant: false, ...settings });
    },
    /** The token of a new share link of one page. */
    async share(who: Person, pageId: string, mode: 'view' | 'edit' = 'view'): Promise<{ id: string; token: string }> {
      const link = await kit.ok<{ id: string; url: string }>(who, 'POST', `/api/pages/${pageId}/shares`, { mode, includeChildren: false });
      return { id: link.id, token: link.url.split('/share/')[1] };
    },
    /** Joins the live document of a page as a browser tab does, with an empty document or `held`, a copy from before. Undefined when the upgrade is refused. */
    async join(pageId: string, as: { person?: Person; share?: string; held?: Y.Doc } = {}): Promise<Room | undefined> {
      let refused = false;
      const headers = as.person ? { Cookie: as.person.cookie } : undefined;
      const Socket = class extends WS {
        constructor(url: string, protocols?: string | string[]) {
          super(url, protocols, { headers });
          this.on('unexpected-response', () => {
            refused = true;
          });
          this.on('error', () => {});
        }
      } as unknown as typeof globalThis.WebSocket;
      const doc = as.held ?? new Y.Doc();
      const params: Record<string, string> = { tableOrder: 'rank', ...(as.share ? { share: as.share } : {}) };
      const provider = new WebsocketProvider(`ws://127.0.0.1:${port}/collab`, pageId, doc, { params, WebSocketPolyfill: Socket, disableBc: true });
      // A copy from before may get no answer: then nothing is to be waited for but the time an answer takes.
      for (let i = 0; !provider.synced && !refused; i++) {
        if (as.held && i > 80) break;
        if (i > 800) throw new Error('the live document did not sync');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (refused) {
        provider.destroy();
        return undefined;
      }
      return { doc, leave: () => provider.destroy() };
    },
    async waitFor(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
      for (let i = 0; !(await check()); i++) {
        if (i > 400) throw new Error(`timed out: ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    /** Puts a file into the working tree the way a git pull does. */
    async arrive(space: string, relPath: string, content: string | Buffer): Promise<string> {
      const abs = path.join(storage.getSpaceDir(space), relPath);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content);
      await storage.scanSpace(space);
      return abs;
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
