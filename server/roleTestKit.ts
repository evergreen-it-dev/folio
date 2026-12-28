/**
 * Shared setup of the tests about who may write where: the routes, hooks and sockets as server/index.ts mounts them,
 * on a real port, with people who sign in by cookie or call /mcp with their own token.
 */
import * as fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import * as fastifyCookieModule from '@fastify/cookie';
import * as fastifyMultipartModule from '@fastify/multipart';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import Fastify from 'fastify';
import type { User } from '../shared/contracts.js';
import * as session from './auth/session.js';
import * as authStore from './auth/store.js';
import * as collab from './collab.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerPublicFormRoutes } from './forms/routes.js';
import { registerMcpRoutes } from './mcpRoutes.js';
import * as pageAccess from './pageAccess.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import { registerPublicSiteRoutes } from './publicSiteRoutes.js';
import { registerPublicShareRoutes } from './routes.js';
import * as storage from './storage.js';
import { __setTrashRootForTests } from './trash/paths.js';

export interface Person {
  user: User;
  cookie: string;
  token: string;
}

export interface ToolAnswer {
  isError: boolean;
  text: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

export async function roleKit() {
  const teardownSchema = await setUpTestSchema();
  await fs.mkdir(path.dirname(storage.REPOS_DIR), { recursive: true });
  const trashRoot = await fs.mkdtemp(path.join(path.dirname(storage.REPOS_DIR), '.trash-test-'));
  __setTrashRootForTests(trashRoot);
  const spaces: string[] = [];

  const app = Fastify();
  app.decorateRequest('authUser', null);
  app.setErrorHandler((err, _request, reply) =>
    reply.status(err instanceof HttpError ? err.status : 500).send({ error: err instanceof Error ? err.message : 'internal error' }),
  );
  await app.register(fastifyMultipartModule.default);
  await app.register(fastifyCookieModule.default);
  registerPublicShareRoutes(app);
  registerPublicFormRoutes(app);
  registerPublicSiteRoutes(app);
  registerMcpRoutes(app);
  await app.register(async (scope) => registerProtectedRoutes(scope, { skipBootBackfill: true }));
  await app.listen({ port: 0, host: '127.0.0.1' });
  collab.initCollab();
  collab.attachToServer(app.server);
  const { port } = app.server.address() as AddressInfo;

  return {
    app,
    port,
    async person(name: string, isAdmin = false): Promise<Person> {
      const stamp = `${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
      const user = await authStore.createUser({ email: `${name.toLowerCase()}-${stamp}@example.com`, name, passwordHash: 'x', isAdmin });
      return {
        user,
        cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}`,
        token: (await authStore.createApiToken(user.id, 'agent', ['read', 'write'])).token,
      };
    },
    /** A private space with its members, the first `admin` as its creator. */
    async space(name: string, members: Array<[Person, 'admin' | 'editor' | 'viewer']>): Promise<string> {
      const slug = (await storage.createSpace(`${name} ${Date.now()}`, members.find(([, role]) => role === 'admin')![0].user.id)).slug;
      spaces.push(slug);
      for (const [who, role] of members) await authStore.setMembership(slug, who.user.id, role);
      return slug;
    },
    request: (who: Person | null, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
      app.inject({ method, url, headers: who ? { cookie: who.cookie } : {}, ...(payload ? { payload } : {}) }),
    upload(who: Person, space: string, parentPath: string, name: string, data: Buffer) {
      const b = 'role-kit-boundary';
      const payload = Buffer.concat([
        Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="parentPath"\r\n\r\n${parentPath}\r\n--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/pdf\r\n\r\n`),
        data,
        Buffer.from(`\r\n--${b}--\r\n`),
      ]);
      return app.inject({ method: 'POST', url: `/api/spaces/${space}/file`, payload, headers: { cookie: who.cookie, 'content-type': `multipart/form-data; boundary=${b}` } });
    },
    /** One tool call over HTTP, as an MCP client with the person's token. */
    async tool(who: Person, name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
      const client = new Client({ name: 'role-kit', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${who.token}` } } }));
      try {
        const res = await client.callTool({ name, arguments: args });
        return { isError: res.isError === true, text: (res.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n'), data: res.structuredContent };
      } finally {
        await client.close();
      }
    },
    restrict: async (by: Person, pageId: string, grants: Array<[Person, 'viewer' | 'editor']> = []) =>
      pageAccess.setAccess(by.user, await storage.requireEntry(pageId), 'restricted', grants.map(([who, role]) => ({ userId: who.user.id, role }))),
    /** Space-relative paths of every page of the space, sorted. */
    paths: async (space: string) => (await storage.listEntries(space)).map((e) => e.relPath).sort(),
    async close(): Promise<void> {
      app.server.closeAllConnections();
      await app.close();
      for (const slug of spaces) await deleteTestSpace(slug);
      __setTrashRootForTests(null);
      await fs.rm(trashRoot, { recursive: true, force: true });
      await teardownSchema();
    },
  };
}

export type RoleKit = Awaited<ReturnType<typeof roleKit>>;
