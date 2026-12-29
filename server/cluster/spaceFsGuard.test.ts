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
