import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * The files of a space are reached through server/cluster/spaceFs.ts. This guard fails on any other file of server/ that
 * gets hold of node:fs, or of a read or write of lateWrite.ts, atomicWrite.ts or repoBoundary.ts, unless it is listed
 * here with the files it uses them for. `only`: the names it may take.
 */
const SERVER = path.resolve(import.meta.dirname, '..');

const ALLOWED: ReadonlyMap<string, { why: string; only?: readonly string[] }> = new Map([
  ['cluster/spaceFs.ts', { why: 'the way itself' }],
  ['cluster/lateWrite.ts', { why: 'behind spaceFs: the late-write protocol' }],
  ['atomicWrite.ts', { why: 'behind spaceFs: temp file and rename' }],
  ['repoBoundary.ts', { why: 'behind spaceFs: the symlink checks' }],
  ['cluster/config.ts', { why: 'package.json', only: ['readFileSync'] }],
  ['cluster/mountCheck.ts', { why: 'the mount options of data/repos as a whole, before any space is served' }],
  ['env.ts', { why: 'the .env file' }],
  ['serverText.ts', { why: 'the bundled server texts' }],
  ['index.ts', { why: 'web/dist/index.html' }],
  ['mcp.ts', { why: 'package.json', only: ['readFileSync'] }],
  ['linkPreviewImage.ts', { why: 'which fonts the system has', only: ['existsSync'] }],
  ['artifact/serve.ts', { why: 'bridge.js, a file of the server', only: ['readFileSync'] }],
  ['demo.ts', { why: 'the seed of the demo' }],
  ['assets.ts', { why: 'data/assets' }],
  ['roomSpool.ts', { why: 'data/room-spool, beside data/repos' }],
  ['gitCredentials.ts', { why: 'data/system' }],
  ['gitTree.ts', { why: 'shallow clones under the temp directory' }],
  ['export/pdf.ts', { why: 'temp files and the browser binary' }],
  ['integrations/chat/manifests.ts', { why: 'the bundled app manifests' }],
  ['auth/importJson.ts', { why: 'the JSON import file in data/' }],
  ['trash/paths.ts', { why: 'data/.trash' }],
  ['trash/backfill.ts', { why: 'data/.trash' }],
  ['assistant/codexHome.ts', { why: 'the run directories of Codex' }],
  ['assistant/cursorRuntime.ts', { why: 'the run directories of Cursor' }],
  ['assistant/cursorCliConfig.ts', { why: 'the settings file of the Cursor CLI' }],
  ['assistant/workspace.ts', { why: 'the workspace of the assistant, outside data/repos' }],
  ['db/testSchema.ts', { why: 'test helper' }],
  ['testGitHttp.ts', { why: 'test helper' }],
  ['testGitSpace.ts', { why: 'test helper' }],
  ['testServerProcess.ts', { why: 'test helper' }],
  ['serverProcessKit.ts', { why: 'test helper' }],
  ['serverStallKit.ts', { why: 'test helper' }],
  ['fileTestKit.ts', { why: 'test helper' }],
  ['closedPageTestKit.ts', { why: 'test helper' }],
  ['readerTestKit.ts', { why: 'test helper' }],
  ['publicReaderTestKit.ts', { why: 'test helper' }],
  ['confluenceImportTestKit.ts', { why: 'test helper' }],
  ['roleTestKit.ts', { why: 'test helper' }],
  ['routeTestKit.ts', { why: 'test helper' }],
]);

/** What the modules behind spaceFs do to a file; their other exports (checks, names, the protocol) are free to use. */
const BEHIND: Record<string, ReadonlySet<string>> = {
  lateWrite: new Set(['readRepoBytes', 'readRepoTextFile', 'readRepoTextFileOptional', 'renameRepoPath', 'copyRepoPath', 'removeRepoPath', 'replaceRepoDir', 'repairIfStaleLateWrite']),
  atomicWrite: new Set(['writeFileAtomic', 'writeFileAtomicExclusive', 'rawWriteFileAtomic', 'removeOrphanTempFile']),
  repoBoundary: new Set(['openInOwnRepo', 'readInOwnRepo', 'mkdirInRepo']),
};
const NODE_FS = /^(?:node:)?fs(?:\/promises)?$/;

/** Undefined: every name of `spec` is free. Null: none is. */
function restricted(spec: string): ReadonlySet<string> | null | undefined {
  if (NODE_FS.test(spec)) return null;
  return BEHIND[/(?:^|\/)(\w+)(?:\.(?:js|ts))?$/.exec(spec)?.[1] ?? ''];
}

export function violations(rel: string, text: string): string[] {
  const rule = ALLOWED.get(rel);
  if (rule && !rule.only) return [];
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const namespaces = new Map<string, ReadonlySet<string>>();
  const report = (node: ts.Node, what: string) => found.push(`server/${rel}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${what}: go through cluster/spaceFs.ts`);
  const name = (node: ts.Node, spec: string, taken: string) => {
    const names = restricted(spec);
    if (names === undefined || (names && !names.has(taken))) return;
    if (!names && rule?.only?.includes(taken)) return;
    report(node, `${taken} of ${spec}`);
  };
  const whole = (node: ts.Node, spec: string, alias?: string) => {
    const names = restricted(spec);
    if (names === undefined) return;
    if (names && alias) namespaces.set(alias, names);
    else report(node, `all of ${spec}`);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && !node.importClause?.isTypeOnly) {
      const spec = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (!clause || clause.name) whole(node, spec);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) whole(node, spec, bindings.name.text);
      else if (bindings) for (const el of bindings.elements) if (!el.isTypeOnly) name(el, spec, (el.propertyName ?? el.name).text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && !node.isTypeOnly) {
      const spec = node.moduleSpecifier.text;
      if (node.exportClause && ts.isNamedExports(node.exportClause)) for (const el of node.exportClause.elements) name(el, spec, (el.propertyName ?? el.name).text);
      else whole(node, spec);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
      whole(node, node.moduleReference.expression.text);
    } else if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      const callee = node.expression;
      const loads = callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require') || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'getBuiltinModule');
      if (loads) whole(node, node.arguments[0].text);
    } else if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && ts.isIdentifier(node.expression)) {
      const names = namespaces.get(node.expression.text);
      const taken = ts.isPropertyAccessExpression(node) ? node.name.text : ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
      if (names && (taken === undefined || names.has(taken))) report(node, `${node.expression.text}.${taken ?? '[…]'}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** What starts git, in git.ts and gitExec.ts: refuses a space as spaceFs does. */
const RUNS_GIT = ['spawnGit', 'execGit', 'runGit', 'runGitBytes', 'gitOk'];

/**
 * Handlers on a direct call of spaceFs or gitExec that do not inspect the error beyond `console.*`:
 * `try { ... } catch` clauses, `.catch(console.*)` / `.then(_, console.*)`, and inline `.catch(...)` /
 * `.then(_, ...)` functions (for example `.catch(() => null)`, `.then(use, (_e) => false)`, `catch {`,
 * `catch (err) { return false; }`). A promise `.catch`/`.then` call whose result is unused is exempted
 * when its inline handler is a pure no-op (`() => {}`, `() => undefined`, `() => null`); `try/catch`
 * has no such exemption. Indirect wrappers, non-`console.*` named function references, and handlers that
 * reference the error parameter outside `console.*` are not flagged.
 */
export function blindHandlers(rel: string, text: string): string[] {
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const runGitSet = new Set(RUNS_GIT);
  const names = new Set(RUNS_GIT);
  const namespaces = new Set<string>();
  const gitNamespaces = new Set<string>();
  for (const st of source.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const spec = st.moduleSpecifier.text;
    const bindings = st.importClause?.namedBindings;
    if (!bindings) continue;
    if (/(?:^|\/)spaceFs\.js$/.test(spec)) {
      if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      else for (const el of bindings.elements) names.add(el.name.text);
    } else if (/(?:^|\/)gitExec\.js$/.test(spec)) {
      if (ts.isNamespaceImport(bindings)) gitNamespaces.add(bindings.name.text);
      else {
        for (const el of bindings.elements) {
          const orig = (el.propertyName ?? el.name).text;
          if (runGitSet.has(orig)) names.add(el.name.text);
        }
      }
    }
  }
  const refuses = (node: ts.Node): boolean => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && names.has(callee.text)) return true;
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
        if (namespaces.has(callee.expression.text)) return true;
        if (gitNamespaces.has(callee.expression.text) && runGitSet.has(callee.name.text)) return true;
      }
    }
    return ts.forEachChild(node, (child) => (ts.isFunctionLike(child) ? undefined : refuses(child) || undefined)) ?? false;
  };
  const used = (node: ts.Node): boolean => {
    let parent = node.parent;
    while (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent) || ts.isVoidExpression(parent)) parent = parent.parent;
    return !ts.isExpressionStatement(parent);
  };
  /** Pure no-op cleanup body (`() => {}`, `() => undefined`, `() => null`) with no side effects. */
  const isNoopBody = (body: ts.ConciseBody): boolean => {
    if (ts.isBlock(body)) {
      if (body.statements.length === 0) return true;
      if (body.statements.length === 1 && ts.isReturnStatement(body.statements[0])) {
        const expr = body.statements[0].expression;
        return !expr || (ts.isIdentifier(expr) && expr.text === 'undefined') || expr.kind === ts.SyntaxKind.NullKeyword;
      }
      return false;
    }
    return (ts.isIdentifier(body) && body.text === 'undefined') || body.kind === ts.SyntaxKind.NullKeyword;
  };
  /** Whether `body` inspects a name that `param` binds; `x.err`, `{ err: 1 }`, and logging-only `console.*(err)` do not count. */
  const looksAt = (param: ts.BindingName | undefined, body: ts.Node | undefined): boolean => {
    if (!param || !body) return false;
    const bound = new Set<string>();
    const bind = (name: ts.BindingName): void => {
      if (ts.isIdentifier(name)) bound.add(name.text);
      else for (const el of name.elements) if (ts.isBindingElement(el)) bind(el.name);
    };
    bind(param);
    const insideConsoleCall = (node: ts.Node): boolean => {
      for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
        if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression) && ts.isIdentifier(cur.expression.expression) && cur.expression.expression.text === 'console') {
          return true;
        }
        if (cur === body) break;
      }
      return false;
    };
    const mentions = (node: ts.Node): boolean => {
      const { parent } = node;
      const isKey = (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === node;
      if (ts.isIdentifier(node) && bound.has(node.text) && !isKey && !insideConsoleCall(node)) return true;
      return ts.forEachChild(node, (child) => mentions(child) || undefined) ?? false;
    };
    return mentions(body);
  };
  const isConsoleRef = (node: ts.Node): boolean =>
    ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'console';
  const found: string[] = [];
  const report = (node: ts.Node) => found.push(`server/${rel}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: use unlessRefused or rethrowRefusal of cluster/spaceContext.ts`);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const handler = method === 'catch' ? node.arguments[0] : method === 'then' ? node.arguments[1] : undefined;
      if (handler && refuses(node.expression.expression)) {
        if (isConsoleRef(handler)) report(handler);
        else if ((ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) && !looksAt(handler.parameters[0]?.name, handler.body) && (used(node) || !isNoopBody(handler.body))) report(handler);
      }
    } else if (ts.isTryStatement(node) && node.catchClause && !looksAt(node.catchClause.variableDeclaration?.name, node.catchClause.block) && refuses(node.tryBlock)) report(node.catchClause);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [p] : [];
  });
}

describe('the files of a space are reached through spaceFs', () => {
  it('nothing goes around it', () => {
    const files = sources(SERVER);
    expect(files.length).toBeGreaterThan(100);
    expect(files.flatMap((f) => violations(path.relative(SERVER, f).split(path.sep).join('/'), fs.readFileSync(f, 'utf8')))).toEqual([]);
  });

  it('every listed exception exists and still needs to be one', () => {
    for (const [rel, { why }] of ALLOWED) {
      expect(why, rel).not.toBe('');
      expect(fs.readFileSync(path.join(SERVER, rel), 'utf8'), rel).toMatch(/['"](?:node:)?fs(?:\/promises)?['"]/);
    }
  });

  it('notices each way around it', () => {
    for (const text of [
      `import fs from 'node:fs/promises';`,
      `import * as fsp from 'fs/promises';`,
      `import { type Stats, readFile as rf } from 'node:fs';`,
      `import 'fs';`,
      `import fs = require('node:fs');`,
      `export { readFile } from 'node:fs/promises';`,
      `export * from 'node:fs';`,
      `const { rm } = await import('node:fs/promises');`,
      `const f = require('fs');`,
      `const f = process.getBuiltinModule('fs');`,
      `import { readRepoTextFile } from './cluster/lateWrite.js';`,
      `import { replaceRepoDir as swap } from '../cluster/lateWrite.js';`,
      `import { writeFileAtomic } from './atomicWrite.js';`,
      `export { writeFileAtomic } from './atomicWrite.js';`,
      `export * from './atomicWrite.js';`,
      `import { openInOwnRepo } from './repoBoundary.js';`,
      `import * as lateWrite from './cluster/lateWrite.js'; await lateWrite.renameRepoPath(a, b);`,
      `import * as lateWrite from './cluster/lateWrite.js'; await lateWrite['renameRepoPath'](a, b);`,
    ]) {
      expect(violations('pages.ts', text), text).toHaveLength(1);
    }
    expect(violations('mcp.ts', `import { writeFileSync } from 'node:fs';`)).toHaveLength(1);
  });

  it('lets types, spaceFs and the protocol of lateWrite pass', () => {
    for (const text of [
      `import type { Stats } from 'node:fs';`,
      `import { type FileHandle } from 'node:fs/promises';`,
      `import * as spaceFs from './cluster/spaceFs.js';`,
      `import { isAtomicTempName } from './atomicWrite.js';`,
      `import { isInsideOwnRepo } from './repoBoundary.js';`,
      `import * as lateWrite from './cluster/lateWrite.js'; await lateWrite.beforePush(space, dir, 'main', commit);`,
    ]) {
      expect(violations('pages.ts', text), text).toEqual([]);
    }
    expect(violations('mcp.ts', `import { readFileSync } from 'node:fs';`)).toEqual([]);
  });
});

describe('the refusal of a space is not read as a missing file', () => {
  it('nowhere', () => {
    expect(sources(SERVER).flatMap((f) => blindHandlers(path.relative(SERVER, f).split(path.sep).join('/'), fs.readFileSync(f, 'utf8')))).toEqual([]);
  });

  it('notices each way to do it, and lets the others pass', () => {
    const own = `import * as spaceFs from './cluster/spaceFs.js'; import { lstat as look } from './cluster/spaceFs.js'; import { runGit as rawRunGit } from './cluster/gitExec.js';\n`;
    for (const text of [
      `const st = await spaceFs.lstat(p).catch(() => null);`,
      `const st = (await look(p).catch(function () { return null; }))?.isFile();`,
      `const there = () => spaceFs.access(p).then(() => true, () => false);`,
      `const text = await spaceFs.readFile(p).then((b) => b.toString()).catch(() => '');`,
      `async function f() { try { await spaceFs.access(p); return true; } catch { return false; } }`,
      `const out = await execGit(dir, ['status']).catch(() => null);`,
      `const out = await rawRunGit(dir, ['status']).catch(() => null);`,
      `let missing = false; await spaceFs.stat(p).catch(() => { missing = true; });`,
      `async function f() { try { await spaceFs.access(p); return true; } catch (err) { return false; } }`,
      `const st = await spaceFs.lstat(p).catch((_e) => null);`,
      `const there = () => spaceFs.access(p).then(() => true, (_e) => false);`,
      `const st = await spaceFs.lstat(p).catch(({ code }) => null);`,
      `const st = await spaceFs.lstat(p).catch((err) => result.err);`,
      `const text = await spaceFs.readFile(p, 'utf8').catch((err) => { console.warn(err); return ''; });`,
      `await spaceFs.readFile(p, 'utf8').catch((err) => console.warn(err));`,
      `await spaceFs.readFile(p, 'utf8').then(use, (err) => console.error('failed', err));`,
      `await spaceFs.readFile(p, 'utf8').catch(console.warn);`,
      `await spaceFs.readFile(p, 'utf8').then(use, console.error);`,
    ]) {
      expect(blindHandlers('pages.ts', own + text), text).toHaveLength(1);
    }
    for (const text of [
      `const st = await spaceFs.lstat(p).catch(unlessRefused(null));`,
      `const text = await spaceFs.readFile(p, 'utf8').catch((err) => { rethrowRefusal(err); console.warn(err); return ''; });`,
      `const st = await spaceFs.lstat(p).catch((err) => { if (err.code === 'ENOENT') return null; throw err; });`,
      `const st = await spaceFs.lstat(p).catch(({ code }) => { if (code !== 'ENOENT') throw new Error(code); });`,
      `const out = await spaceFs.lstat(p).catch((err) => ({ err }));`,
      `await spaceFs.rm(tmp).catch(() => {});`,
      `await spaceFs.rm(tmp).catch((_e) => {});`,
      `try { await spaceFs.access(p); } catch (err) { rethrowRefusal(err); }`,
      `const row = await query('SELECT 1').catch(() => null);`,
    ]) {
      expect(blindHandlers('pages.ts', own + text), text).toEqual([]);
    }
  });
});
