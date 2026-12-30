/**
 * ROUTE_METADATA against the routes the server registers, in both directions. server/index.ts cannot be imported (it
 * starts the server), so its syntax tree says what it mounts, and the test mounts the same. A use of the Fastify
 * instance the test does not know is refused rather than skipped.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fastifyCookieModule from '@fastify/cookie';
import * as fastifyCorsModule from '@fastify/cors';
import * as fastifyMultipartModule from '@fastify/multipart';
import * as fastifyStaticModule from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spaStaticOptions } from '../spaFallback.js';
import { NON_ROUTE_METADATA, ROUTE_METADATA } from './routeConfig.js';

type Registrar = (app: FastifyInstance, options: unknown) => unknown;

const SERVER = path.resolve(import.meta.dirname, '..');
const parse = (file: string) => ts.createSourceFile(file, fs.readFileSync(path.join(SERVER, file), 'utf8'), ts.ScriptTarget.Latest, true);

/** The Fastify plugins of index.ts, by the name they have there. */
const PLUGINS: Record<string, (app: FastifyInstance) => PromiseLike<unknown>> = {
  fastifyCors: (app) => app.register(fastifyCorsModule.default, { origin: true }),
  fastifyMultipart: (app) => app.register(fastifyMultipartModule.default),
  fastifyCookie: (app) => app.register(fastifyCookieModule.default),
  fastifyStatic: (app) => app.register(fastifyStaticModule.default, spaStaticOptions(os.tmpdir())),
};
/** These return the instance, so a route could be chained to them. */
const CHAINABLE = ['register', 'addHook', 'decorateRequest', 'setErrorHandler', 'setNotFoundHandler'];
const HARMLESS = ['close', 'listen', 'log'];

/** What index.ts mounts on its Fastify instance, in order, and every use of the instance that is not understood. */
function readMounts(index: ts.SourceFile) {
  const imported = new Map<string, { file: string; name: string }>();
  const namespaces = new Map<string, string>();
  for (const statement of index.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.moduleSpecifier.text.startsWith('.')) continue;
    const bindings = statement.importClause?.namedBindings;
    const file = path.normalize(statement.moduleSpecifier.text.replace(/\.js$/, '.ts'));
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.set(bindings.name.text, file);
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const el of bindings.elements) imported.set(el.name.text, { file, name: (el.propertyName ?? el.name).text });
  }

  const mounts: string[] = [];
  const shell: string[] = [];
  const attached: string[] = [];
  const refused: string[] = [];
  const instances = new Set(['app']);
  const refuse = (node: ts.Node) => void refused.push(node.getText().slice(0, 100));
  /** Written out, and without a `prefix`: that would move every route of the plugin. */
  const plainOptions = (node: ts.Expression) =>
    ts.isObjectLiteralExpression(node) && node.properties.every((p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text !== 'prefix');

  const visitRegister = (call: ts.CallExpression, receiver: ts.Expression) => {
    const [plugin, options] = call.arguments;
    if (!plugin || !ts.isIdentifier(receiver) || !instances.has(receiver.text)) return refuse(call);
    if (ts.isArrowFunction(plugin) || ts.isFunctionExpression(plugin)) {
      const scope = plugin.parameters[0]?.name;
      if (options || !scope || !ts.isIdentifier(scope)) return refuse(call);
      instances.add(scope.text); // its body is read like the rest
    } else if (ts.isIdentifier(plugin) && Object.hasOwn(PLUGINS, plugin.text)) {
      // The options of @fastify/static decide which routes it adds: only those the test mounts it with. No other plugin has such options.
      const known = plugin.text === 'fastifyStatic' ? options && ts.isCallExpression(options) && options.expression.getText() === 'spaStaticOptions' : !options || plainOptions(options);
      if (!known) return refuse(call);
      mounts.push(plugin.text);
    } else if (ts.isIdentifier(plugin) && imported.has(plugin.text) && !options) {
      mounts.push(plugin.text);
    } else refuse(call);
  };

  const visitInstance = (id: ts.Identifier) => {
    const parent = id.parent;
    if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === id) return;
    if (ts.isPropertyAccessExpression(parent)) {
      const member = parent.name.text;
      if (HARMLESS.includes(member)) return;
      if (member === 'server') {
        const use = parent.parent;
        if (ts.isPropertyAccessExpression(use) && use.expression === parent && ts.isCallExpression(use.parent) && use.parent.expression === use) {
          if (use.name.text === 'address') return;
          if (use.name.text === 'on' && use.parent.arguments[0] && ts.isStringLiteralLike(use.parent.arguments[0]) && use.parent.arguments[0].text === 'upgrade') return;
        }
        if (
          ts.isCallExpression(use) &&
          use.arguments[0] === parent &&
          ts.isPropertyAccessExpression(use.expression) &&
          use.expression.name.text === 'attachToServer' &&
          namespaces.has(use.expression.expression.getText())
        ) {
          return;
        }
        return refuse(use);
      }
      const call = parent.parent;
      const result = ts.isAwaitExpression(call.parent) ? call.parent.parent : call.parent;
      if (!CHAINABLE.includes(member) || !ts.isCallExpression(call) || call.expression !== parent || !ts.isExpressionStatement(result)) return refuse(call);
      if (member === 'addHook' || member === 'setNotFoundHandler') shell.push(member);
      return;
    }
    // registerX(app, ...)
    if (ts.isCallExpression(parent) && parent.arguments[0] === id && ts.isIdentifier(parent.expression) && imported.has(parent.expression.text)) {
      if (parent.arguments.some((arg) => ts.isObjectLiteralExpression(arg) && !plainOptions(arg))) return refuse(parent);
      mounts.push(parent.expression.text);
      return;
    }
    refuse(parent);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'register') visitRegister(node, node.expression.expression);
      // <module>.attachToServer(app.server): its WebSocket listener
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'attachToServer' && node.arguments[0]?.getText() === 'app.server') {
        attached.push(namespaces.get(node.expression.expression.getText()) ?? node.getText());
      }
      if (node.expression.getText() === 'Fastify' && !(ts.isVariableDeclaration(node.parent) && node.parent.name.getText() === 'app')) refuse(node);
    }
    if (ts.isIdentifier(node) && instances.has(node.text)) visitInstance(node);
    ts.forEachChild(node, visit);
  };
  visit(index);
  return { mounts, shell, attached, refused, imported };
}

const { mounts, shell, attached, refused, imported } = readMounts(parse('index.ts'));

/** The paths the `upgrade` listeners of a file compare the request's pathname with. */
function upgradePaths(file: string): string[] {
  const paths = new Set<string>();
  const isPathname = (node: ts.Node) => /(^|\.)pathname$/.test(node.getText());
  const inListener = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) {
      const { parent } = node;
      if (ts.isBinaryExpression(parent) && (isPathname(parent.left) || isPathname(parent.right))) paths.add(node.text);
      if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression) && parent.expression.name.text === 'startsWith' && isPathname(parent.expression.expression)) paths.add(node.text);
    }
    ts.forEachChild(node, inListener);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'on') {
      const [event, listener] = node.arguments;
      if (event && listener && ts.isStringLiteralLike(event) && event.text === 'upgrade') inListener(listener);
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file));
  return [...paths].sort();
}

const registered = new Set<string>();

beforeAll(async () => {
  vi.stubEnv('FOLIO_PWA', 'off'); // registers GET /sw.js as well
  const app = Fastify();
  app.decorateRequest('authUser', null);
  app.addHook('onRoute', (route) => {
    for (const method of [route.method].flat()) registered.add(`${method} ${route.url}`);
  });
  for (const mounted of mounts) {
    if (Object.hasOwn(PLUGINS, mounted)) {
      await PLUGINS[mounted]!(app);
      continue;
    }
    const { file, name } = imported.get(mounted)!;
    const register = ((await import(path.join(SERVER, file))) as Record<string, Registrar>)[name]!;
    // Registering calls none of the options; skipBootBackfill keeps the trash routes from reading data/.
    await app.register(async (scope) => void (await register(scope, { skipBootBackfill: true, serveSpa: () => undefined })));
  }
  await app.ready();
  await app.close();
}, 60_000);

afterAll(() => vi.unstubAllEnvs());

describe('ROUTE_METADATA', () => {
  it('has an entry for every registered route', () => {
    expect(registered.size).toBeGreaterThan(500); // HEAD twins included
    const covered = (key: string) => Object.hasOwn(ROUTE_METADATA, key) || (key.startsWith('HEAD ') && Object.hasOwn(ROUTE_METADATA, key.replace('HEAD', 'GET')));
    expect([...registered].filter((key) => !covered(key))).toEqual([]);
  });

  it('has no entry for a route that does not exist', () => {
    expect(Object.keys(ROUTE_METADATA).filter((key) => !registered.has(key))).toEqual([]);
  });

  it('names only parameters its route pattern has', () => {
    const wrong = Object.entries(ROUTE_METADATA).filter(([key, meta]) => {
      const params = [...key.matchAll(/:(\w+)/g)].map((m) => m[1]);
      if (meta.routing === 'process-local') return meta.param !== undefined && !params.includes(meta.param);
      const space = 'space' in meta ? meta.space : undefined;
      if (space?.in === 'path') return !params.includes(space.name);
      if (space?.in === 'signed-path') return !key.endsWith('/*');
      return space?.in === 'argument'; // MCP only
    });
    expect(wrong.map(([key]) => key)).toEqual([]);
  });

  it('understands every use server/index.ts makes of its Fastify instance', () => {
    expect(refused).toEqual([]);
  });

  it('refuses unknown app.server uses such as a direct WebSocketServer mount', () => {
    const sample = ts.createSourceFile(
      'index.ts',
      "new WebSocketServer({ server: app.server, path: '/new' }); app.server.on('request', () => {});",
      ts.ScriptTarget.Latest,
      true,
    );
    expect(readMounts(sample).refused).toHaveLength(2);
  });
});

describe('NON_ROUTE_METADATA', () => {
  const upgradeKeys = Object.keys(NON_ROUTE_METADATA).filter((key) => key.startsWith('UPGRADE '));

  it('names the paths the WebSocket listeners take', () => {
    const declared = upgradeKeys.map((key) => key.replace(/^UPGRADE /, '').replace(/\/:\w+$/, '')).sort();
    const listeners = fs
      .readdirSync(SERVER, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
      .filter((file) => /\.on\(\s*['"]upgrade['"]/.test(fs.readFileSync(path.join(SERVER, file), 'utf8')));
    expect(listeners.filter((file) => upgradePaths(file).length === 0)).toEqual([]);
    // index.ts closes the sockets of every path that no other listener takes, so it lists them all.
    expect(upgradePaths('index.ts')).toEqual(declared);
    const others = listeners.filter((file) => file !== 'index.ts').sort();
    expect(others.flatMap(upgradePaths).sort()).toEqual(declared);
    expect([...attached].sort()).toEqual(others);
  });

  it('counts the app shell once: one hook for `/` and one not-found handler', () => {
    expect(shell.sort()).toEqual(['addHook', 'setNotFoundHandler']);
    expect(Object.keys(NON_ROUTE_METADATA)).toEqual([...upgradeKeys, 'GET app shell']);
  });
});
