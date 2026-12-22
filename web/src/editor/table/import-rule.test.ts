/**
 * Import rule of the table editor (stage 4 of the editor cleanup).
 *
 * The folders listed in RULED hold code that must not know the editor library:
 * no `@codemirror/*`, no `y-codemirror.next`, no `yjs`. A file may import only
 * from its own folder, from the folders MAY_IMPORT lists for it, from
 * `shared/` and from the few modules in OUTSIDE_OK (the type-only
 * `table/host.ts` among them). Imports are followed transitively, so a pure
 * file cannot reach CodeMirror through a helper either; what the helpers pull
 * in from other packages (i18next, zod) is no concern of this rule. A ruled
 * file's own package imports must be none. Test files may also import
 * `vitest`. Step 6 added 'ui' to RULED; step 7 put the cell session in ui/ (it needs nothing the host does not give it).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const RULED = ['model', 'ui'];
/** Besides its own folder, which ruled folders a ruled folder may import from. */
const MAY_IMPORT: Record<string, string[]> = { model: [], ui: ['model'] };
/**
 * Modules outside the ruled folders and shared/ that a ruled folder may use,
 * per folder: none of them reaches CodeMirror (checked transitively below),
 * none touches the editor's state. `model/` stays on the strict list.
 */
const UI_OK = [
  'web/src/markdown/tableSyntax.ts',
  'web/src/markdown/tablePin.ts',
  'web/src/markdown/tablePinHint.ts',
  'web/src/editor/i18n/index.ts',
  'web/src/editor/icons.ts',
  'web/src/editor/popup-menu.ts',
  'web/src/editor/paths.ts',
  'web/src/editor/format.ts',
  'web/src/editor/live-decorations.ts',
  'web/src/editor/table/table-cell-comment.ts',
  'web/src/editor/emoji-popover.ts',
  'web/src/editor/list-start-popover.ts',
  'web/src/editor/upload-text.ts',
  'web/src/editor/link-popover.ts',
  'web/src/editor/page-link.ts',
  'web/src/editor/format-bar.ts',
  'web/src/editor/cell-command.ts',
  'web/src/editor/cell-hold.ts',
  'web/src/editor/refind.ts',
  'web/src/editor/status-editor.ts',
  'web/src/editor/image-panel.ts',
  'web/src/editor/palette-swatches.ts',
];
const OUTSIDE_OK: Record<string, string[]> = {
  model: ['web/src/markdown/tableSyntax.ts'],
  ui: UI_OK,
};
/**
 * Files that may be imported but are not followed: every import in them has to
 * be `import type`, which is gone at build time.
 */
const TYPES_ONLY = ['web/src/editor/table/host.ts'];

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../../..');
const FORBIDDEN = /^(@codemirror\/|y-codemirror\.next$|yjs$)/;

const specifiers = (source: string): string[] =>
  [...source.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\1/g)].map((m) => m[2]);

function resolveLocal(from: string, spec: string): string | null {
  const plain = spec.replace(/\.js$/, ''); // shared/ writes `./x.js` for its Node build
  const base = plain.startsWith('@shared/') ? join(ROOT, 'shared', plain.slice(8)) : resolve(dirname(from), plain);
  for (const ext of ['.ts', '.tsx', '/index.ts']) if (existsSync(base + ext)) return base + ext;
  return existsSync(base) && statSync(base).isFile() ? base : null;
}

const filesIn = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesIn(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []));

/** Every reason a file breaks the rule, following local imports transitively. */
function violations(entry: string, folder: string): string[] {
  const mayImport = [folder, ...(MAY_IMPORT[basename(folder)] ?? []).map((name) => join(dirname(folder), name))];
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (file: string, direct: boolean) => {
    if (seen.has(file)) return;
    seen.add(file);
    const isTest = /\.test\.tsx?$/.test(file);
    for (const spec of specifiers(readFileSync(file, 'utf8'))) {
      const at = `${relative(ROOT, file)} imports '${spec}'`;
      if (FORBIDDEN.test(spec)) out.push(at);
      else if (spec === 'vitest' || spec.startsWith('node:')) { if (direct && !isTest) out.push(at); }
      else if (spec.startsWith('.') || spec.startsWith('@shared/')) {
        const target = resolveLocal(file, spec);
        if (!target) { out.push(`${at} (unresolved)`); continue; }
        const rel = relative(ROOT, target).split(sep).join('/');
        const allowed =
          mayImport.some((dir) => target.startsWith(dir + sep)) ||
          rel.startsWith('shared/') ||
          (OUTSIDE_OK[basename(folder)] ?? []).includes(rel) ||
          TYPES_ONLY.includes(rel);
        if (direct && !allowed) out.push(`${at} (outside ${relative(ROOT, folder)}, shared/ and the allow-list)`);
        else if (!TYPES_ONLY.includes(rel)) visit(target, false);
      } else if (direct) out.push(`${at} (package not allowed)`);
    }
  };
  visit(entry, true);
  return out;
}

describe('table import rule', () => {
  for (const rel of TYPES_ONLY) {
    it(`${rel} imports types only`, () => {
      const source = readFileSync(join(ROOT, rel), 'utf8');
      const plain = [...source.matchAll(/^import\s+(?!type\b)[^;]*?from\s+['"][^'"]+['"]/gms)].map((m) => m[0]);
      expect(plain).toEqual([]);
    });
  }
  for (const name of RULED) {
    const folder = join(HERE, name);
    describe(`table/${name}/`, () => {
      const files = filesIn(folder);
      it('has files to check', () => expect(files.length).toBeGreaterThan(0));
      for (const file of files) {
        it(relative(HERE, file), () => expect(violations(file, folder)).toEqual([]));
      }
    });
  }
});
