import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * A change of a table made from a space's files is `spaceQuery(space, <one statement>)`, or runs inside a
 * `spaceTx(space, …)` callback. This guard looks at every SQL text of server/ that changes one, whatever function it is
 * handed to, and fails when it is anything else.
 */
const SERVER = path.resolve(import.meta.dirname, '..');

const TABLES = [
  'pages_index', 'ydoc_state', 'space_files', 'page_links', 'page_tags', 'page_headings', 'page_blocks', 'artifact_state', 'page_text_backups',
  'page_change_history', 'page_files', 'page_file_grants', 'page_file_marks', 'page_files_adopted', 'space_git_tokens',
];
const NAME = (tables: string) => `(?:\\w+\\.)?"?(?:${tables})"?(?![\\w"])`;
const CHANGES = new RegExp(
  `\\b(?:INSERT\\s+INTO|UPDATE(?:\\s+ONLY)?|DELETE\\s+FROM(?:\\s+ONLY)?|MERGE\\s+INTO|TRUNCATE(?:\\s+TABLE)?|COPY)\\s+${NAME(TABLES.join('|'))}|\\b(?:DELETE\\s+FROM|TRUNCATE(?:\\s+TABLE)?)\\s+${NAME('spaces')}`,
  'i',
);
/** Has no effect, or the wrong one, outside a transaction. */
const NEEDS_TRANSACTION = /;\s*\S|\b(?:BEGIN|COMMIT|ROLLBACK|SAVEPOINT|SET\s+LOCAL)\b|\bpg_(?:try_)?advisory_xact_lock|^\s*SELECT\b[\s\S]*\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b/i;

/** file -> function -> why it names no space. */
const EXCEPTIONS: Record<string, Record<string, string>> = {
  'gitCredentials.ts': { importLegacyTokens: 'the tokens of all spaces in one transaction, at the start' },
  'collab.ts': { pruneTextBackups: 'retention: by age, in every space' },
  'storage.ts': { deleteSpace: 'on a connection taken before the repository moves, with a longer time limit; the move has named the space' },
  'db/testSchema.ts': { deleteTestSpace: 'test helper' },
};
const TEST_KIT = /TestKit\.ts$/;

const nameOf = (callee: ts.Expression): string => (ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '');

function textOf(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((s) => ` ? ${s.literal.text}`).join('');
  return undefined;
}

/** The whole expression a text is a part of: `a + b`, `c ? a : b`, `(a)`, `${a}`. */
function expressionAround(node: ts.Node): ts.Node {
  let at = node;
  while (
    ts.isBinaryExpression(at.parent) || ts.isConditionalExpression(at.parent) || ts.isParenthesizedExpression(at.parent) ||
    ts.isTemplateSpan(at.parent) || ts.isTemplateExpression(at.parent) || ts.isAsExpression(at.parent)
  ) at = at.parent;
  return at;
}

function functionAround(node: ts.Node): string {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) if (ts.isFunctionDeclaration(at) && at.name) return at.name.text;
  return '';
}

/** Whether `call` runs in the callback of a spaceTx, on the connection of that transaction. */
function inSpaceTx(call: ts.CallExpression): boolean {
  const callee = call.expression;
  for (let at: ts.Node = call; at.parent; at = at.parent) {
    const { parent } = at;
    if (!ts.isCallExpression(parent) || nameOf(parent.expression) !== 'spaceTx' || parent.arguments[1] !== at) continue;
    if (ts.isIdentifier(callee)) return callee.text === 'query' || callee.text === 'queryOne';
    if (!ts.isPropertyAccessExpression(callee) || !(ts.isArrowFunction(at) || ts.isFunctionExpression(at))) return false;
    const client = at.parameters[0]?.name;
    return callee.name.text === 'query' && !!client && ts.isIdentifier(client) && ts.isIdentifier(callee.expression) && callee.expression.text === client.text;
  }
  return false;
}

export function violations(rel: string, text: string): string[] {
  if (TEST_KIT.test(rel)) return [];
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found = new Set<string>();
  const report = (node: ts.Node, what: string) => found.add(`server/${rel}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${what}`);
  const uses = new Map<string, ts.Identifier[]>();
  const statements: Array<{ node: ts.Node; sql: string }> = [];
  const collect = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) uses.set(node.text, [...(uses.get(node.text) ?? []), node]);
    const sql = textOf(node);
    if (sql !== undefined && CHANGES.test(sql)) statements.push({ node, sql });
    ts.forEachChild(node, collect);
  };
  collect(source);

  const check = (node: ts.Node, sql: string, seen: ReadonlySet<ts.Node>): void => {
    const whole = expressionAround(node);
    const { parent } = whole;
    // A constant: every use of it counts.
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) && parent.initializer === whole) {
      if (ts.isVariableStatement(parent.parent.parent) && ts.getModifiers(parent.parent.parent)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return void report(node, 'exported SQL is not followed');
      for (const use of uses.get(parent.name.text) ?? []) if (use !== parent.name && !seen.has(use)) check(use, sql, new Set([...seen, use]));
      return;
    }
    if (EXCEPTIONS[rel]?.[functionAround(whole)]) return;
    if (!ts.isCallExpression(parent)) return void report(node, 'SQL that is not handed to spaceQuery or spaceTx');
    if (nameOf(parent.expression) === 'spaceQuery') {
      if (parent.arguments[1] !== whole) report(node, 'spaceQuery takes the space first');
      else if (NEEDS_TRANSACTION.test(sql)) report(node, 'more than one statement: use spaceTx');
      return;
    }
    if (!inSpaceTx(parent)) report(node, 'a change without its space: use spaceQuery or spaceTx');
  };
  for (const { node, sql } of statements) check(node, sql, new Set());

  // spaceQuery is for one statement also where it changes no such table.
  const single = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && nameOf(node.expression) === 'spaceQuery') {
      const sql = node.arguments[1] && textOf(node.arguments[1]);
      if (sql && NEEDS_TRANSACTION.test(sql)) report(node.arguments[1], 'more than one statement: use spaceTx');
    }
    ts.forEachChild(node, single);
  };
  single(source);
  return [...found];
}

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [p] : [];
  });
}

describe('changes of the tables made from files name their space', () => {
  it('no other change is left', () => {
    const files = sources(SERVER);
    expect(files.length).toBeGreaterThan(100);
    expect(files.flatMap((f) => violations(path.relative(SERVER, f).split(path.sep).join('/'), fs.readFileSync(f, 'utf8')))).toEqual([]);
  });

  it('every exception is still a function with such a change', () => {
    for (const [rel, functions] of Object.entries(EXCEPTIONS)) {
      const text = fs.readFileSync(path.join(SERVER, rel), 'utf8');
      for (const name of Object.keys(functions)) expect(text, `${rel} ${name}`).toMatch(new RegExp(`function ${name}\\b`));
    }
  });

  const SQL = 'UPDATE pages_index SET title = $2 WHERE id = $1';
  it('notices a change that names no space', () => {
    for (const text of [
      `await query('${SQL}', [id, t]);`,
      `await queryOne(\`INSERT INTO ydoc_state (page_id) VALUES ($1)\`, [id]);`,
      `await poolQuery('DELETE FROM space_files WHERE space_slug = $1', [space]);`,
      `await getPool().query('DELETE FROM spaces WHERE slug = $1', [space]);`,
      `await run('DELETE FROM page_file_grants g USING page_files f WHERE g.file_id = f.id', []);`,
      `const sql = \`\n  delete\n  from page_links WHERE source_page_id = $1\`; await query(sql, [id]);`,
      `const sql = 'DELETE FROM page_files' + where; const again = sql; await query(again);`,
      `await query(\`WITH gone AS (DELETE FROM page_files WHERE id = $1 RETURNING path) SELECT path FROM gone\`, [id]);`,
      `await query('INSERT INTO "space_git_tokens" (space_slug) VALUES ($1)', [space]);`,
      `await query('UPDATE public.pages_index SET title = $1', [t]);`,
      `await query(all ? '${SQL}' : other, [id]);`,
      `const statements = ['${SQL}'];`,
      `export const RENAME = '${SQL}';`,
      `await withTransaction(async (client) => { await client.query('${SQL}', [id, t]); });`,
    ]) {
      expect(violations('pages.ts', text), text).toHaveLength(1);
    }
  });

  it('notices one that leaves the transaction it is written in', () => {
    for (const call of [`poolQuery('${SQL}')`, `getPool().query('${SQL}')`, `other.query('${SQL}')`, `run('${SQL}')`]) {
      expect(violations('pages.ts', `await spaceTx(space, async (client) => { await ${call}; });`), call).toHaveLength(1);
    }
    expect(violations('pages.ts', `const helper = () => query('${SQL}'); await spaceTx(space, helper);`)).toHaveLength(1);
  });

  it('notices a spaceQuery that needs a transaction', () => {
    for (const sql of [
      'DELETE FROM page_tags WHERE page_id = $1; DELETE FROM page_links WHERE source_page_id = $1',
      'SELECT pg_advisory_xact_lock($1)',
      'SELECT 1 FROM pages_index WHERE id = $1 FOR NO KEY UPDATE',
      'BEGIN',
    ]) {
      expect(violations('pages.ts', `await spaceQuery(space, '${sql}', [id]);`), sql).toHaveLength(1);
    }
  });

  it('lets the two ways, reads and other tables pass', () => {
    for (const text of [
      `await spaceQuery(space, '${SQL}', [id, t]);`,
      `await spaceQuery<{ id: string }>(space, 'DELETE FROM spaces WHERE slug = $1 RETURNING slug;', [space]);`,
      `const sql = '${SQL}'; const upsert = () => spaceQuery(space, sql, [id]);`,
      `await spaceTx(space, async (client) => { await client.query('${SQL}', [id, t]); await query('${SQL}', [id, t]); });`,
      `await query('SELECT id FROM pages_index WHERE id = $1 FOR UPDATE', [id]);`,
      `await query('UPDATE page_files_seen SET n = 1');`,
      `// await query('${SQL}')`,
    ]) {
      expect(violations('pages.ts', text), text).toEqual([]);
    }
  });
});
