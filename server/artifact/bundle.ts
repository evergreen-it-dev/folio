/**
 * Artifacts: the bundle directory on disk (`<slug>.artifact/`). Reading it
 * (manifest + file list), fingerprinting it for the scan, resolving a file
 * inside it safely for /art, writing a whole new bundle atomically enough
 * (temp sibling + rename swap), and zipping it for download.
 *
 * No space lookups, so storage.ts can use it without an import cycle; in cluster
 * mode the swap goes through the late-write protocol (server/cluster/lateWrite.ts).
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import JSZip from 'jszip';
import * as spaceFs from '../cluster/spaceFs.js';
import { rethrowRefusal } from '../cluster/spaceContext.js';
import { mkdirInRepo, readRepoBytes, readRepoTextFile, repairIfStaleLateWrite, replaceRepoDir, writeFileAtomic } from '../cluster/spaceFs.js';
import { ARTIFACT_LIMITS, type ArtifactManifest } from '../../shared/contracts.js';
import { ARTIFACT_MANIFEST_FILE, htmlVisibleText, parseArtifactManifest, type ParsedArtifactManifest } from './manifest.js';
import { isInsideOwnRepo, isOwnPath } from '../repoBoundary.js';

/**
 * Temp siblings a bundle write leaves only when its process died mid-swap: `.q3.artifact.<pid>.<hex>.tmp` (new) and
 * `.q3.artifact.<pid>.<hex>o.tmp` (old). Shaped like writeFileAtomic's temp names so git's ATOMIC_TEMP_PATHSPEC never
 * stages one either.
 */
const TEMP_BUNDLE_RE = /^\..+\.artifact\.\d+\.[0-9a-f]+o?\.tmp$/i;

export function isTempBundleName(name: string): boolean {
  return TEMP_BUNDLE_RE.test(name);
}

/** Removes a leftover temp bundle directory older than `minAgeMs` (a live write holds the space lock for seconds at most). */
export async function removeOrphanTempBundle(abs: string, minAgeMs = 10 * 60 * 1000): Promise<void> {
  try {
    const st = await spaceFs.lstat(abs);
    if (!st.isDirectory() || Date.now() - st.mtimeMs < minAgeMs) return;
    await spaceFs.rm(abs, { recursive: true, force: true });
  } catch (err) {
    rethrowRefusal(err);
    /* gone already */
  }
}

export interface BundleFile {
  /** POSIX path inside the bundle. */
  path: string;
  size: number;
  mtimeMs: number;
}

const isMissingFsErr = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** Permanent path-invalid errors on an artifact entry (missing, symlink loop, overlong name, directory): never transient read failures. */
const isInvalidEntryFsErr = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'ENAMETOOLONG' || code === 'EISDIR';
};

/**
 * Every regular file of the bundle (the manifest included), sorted by path. Symlinks and
 * dot entries are skipped (never served, never zipped). Stops after `limit` files.
 */
export async function listBundleFiles(dirAbs: string, limit = ARTIFACT_LIMITS.maxFiles * 2, onReadError?: () => void): Promise<{ files: BundleFile[]; dirMtimeMs: number; truncated: boolean }> {
  const files: BundleFile[] = [];
  let dirMtimeMs = 0;
  let truncated = false;
  if (!(await isOwnPath(dirAbs))) return { files, dirMtimeMs, truncated };
  async function walk(abs: string, rel: string, depth: number): Promise<void> {
    if (depth > 32 || truncated) return;
    let st;
    try {
      st = await spaceFs.lstat(abs);
    } catch (err) {
      rethrowRefusal(err);
      if (!isMissingFsErr(err)) onReadError?.();
      return;
    }
    dirMtimeMs = Math.max(dirMtimeMs, st.mtimeMs);
    let dirents;
    try {
      dirents = await spaceFs.readdir(abs, { withFileTypes: true });
    } catch (err) {
      rethrowRefusal(err);
      if (!isMissingFsErr(err)) onReadError?.();
      return;
    }
    for (const d of dirents) {
      if (d.name.startsWith('.')) continue;
      const childAbs = path.join(abs, d.name);
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) {
        await walk(childAbs, childRel, depth + 1);
      } else if (d.isFile()) {
        if (files.length >= limit) {
          truncated = true;
          return;
        }
        try {
          const fst = await spaceFs.lstat(childAbs);
          if (fst.isFile()) files.push({ path: childRel, size: fst.size, mtimeMs: fst.mtimeMs });
        } catch (err) {
          rethrowRefusal(err);
          if (!isMissingFsErr(err)) onReadError?.();
        }
      }
    }
  }
  await walk(dirAbs, '', 0);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, dirMtimeMs, truncated };
}

/**
 * What the scan compares to decide whether a bundle changed: the newest mtime of any
 * file or folder in it, and the total size plus the file count (a file removed and
 * another of the same size added still moves the folder's mtime).
 */
export async function bundleFingerprint(dirAbs: string, onReadError?: () => void): Promise<{ mtime: Date; size: number }> {
  const { files, dirMtimeMs } = await listBundleFiles(dirAbs, undefined, onReadError);
  let mtimeMs = dirMtimeMs;
  let size = 0;
  for (const f of files) {
    mtimeMs = Math.max(mtimeMs, f.mtimeMs);
    size += f.size;
  }
  // Whole milliseconds: timestamptz keeps microseconds, but the comparison must be exact across a round trip.
  return { mtime: new Date(Math.floor(mtimeMs)), size: size + files.length };
}

export interface BundleInfo extends ParsedArtifactManifest {
  /** Files other than the manifest, sorted by path. */
  files: Array<{ path: string; size: number }>;
  /** The manifest's text (null without one). */
  manifestText: string | null;
}

/** Text of the bundle's artifact.yaml, null without one (or when it is not a regular file / too large). */
export async function readManifestText(dirAbs: string): Promise<string | null> {
  const abs = path.join(dirAbs, ARTIFACT_MANIFEST_FILE);
  if (!(await isInsideOwnRepo(abs))) return null;
  // Repair stale late-writes (including a stale unlink or oversized write) before lstat, and let DB/lease errors propagate.
  await repairIfStaleLateWrite(abs);
  let st;
  try {
    st = await spaceFs.lstat(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
  if (!st.isFile() || st.size > 256 * 1024) return null;
  try {
    return await readRepoTextFile(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return null;
    throw err;
  }
}

/** Manifest, file list and the problems a reader should see (no entry, unsafe manifest…). */
export async function readBundleInfo(dirAbs: string): Promise<BundleInfo> {
  const manifestText = await readManifestText(dirAbs);
  const parsed = parseArtifactManifest(manifestText, path.basename(dirAbs));
  const { files, truncated } = await listBundleFiles(dirAbs);
  const listed = files.filter((f) => f.path !== ARTIFACT_MANIFEST_FILE).map((f) => ({ path: f.path, size: f.size }));
  const warnings = [...parsed.warnings];
  if (truncated) warnings.push(`The bundle has more than ${ARTIFACT_LIMITS.maxFiles * 2} files; only the first are listed.`);
  const m = parsed.manifest;
  if (m.type !== 'embed' && m.entry && !listed.some((f) => f.path === m.entry)) warnings.push(`The entry file ${m.entry} is missing from the bundle.`);
  if (m.source?.file && !listed.some((f) => f.path === m.source!.file)) warnings.push(`The source file ${m.source.file} is missing from the bundle.`);
  return { ...parsed, warnings, files: listed, manifestText };
}

/**
 * The absolute path of `rel` inside the bundle when it is a regular file reached without
 * crossing a symlink (the bundle directory itself may not be one either); null otherwise.
 */
export async function resolveBundleFile(dirAbs: string, rel: string, onReadError?: () => void): Promise<string | null> {
  if (!rel || rel.split('/').some((p) => p === '' || p === '.' || p === '..' || p.startsWith('.'))) return null;
  if (/[\u0000\\]/.test(rel)) return null;
  try {
    if (!(await isOwnPath(dirAbs))) return null;
    const realDir = await spaceFs.realpath(dirAbs);
    const wanted = path.join(realDir, ...rel.split('/'));
    const real = await spaceFs.realpath(wanted);
    if (real !== wanted) return null;
    const st = await spaceFs.lstat(real);
    return st.isFile() ? real : null;
  } catch (err) {
    rethrowRefusal(err);
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (typeof code === 'string' && !isInvalidEntryFsErr(err)) onReadError?.();
    return null;
  }
}

/** The text a scan indexes for an artifact: its title, then what a reader sees in the entry page. */
export async function bundleSearchText(dirAbs: string, info: Pick<BundleInfo, 'manifest'>, onReadError?: () => void): Promise<string> {
  const m: ArtifactManifest = info.manifest;
  const parts: string[] = [];
  if (m.title) parts.push(m.title);
  if (m.type !== 'embed' && m.entry) {
    const abs = await resolveBundleFile(dirAbs, m.entry, onReadError);
    if (abs) {
      let st;
      try {
        st = await spaceFs.stat(abs);
      } catch (err) {
        rethrowRefusal(err);
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (typeof code === 'string' && !isInvalidEntryFsErr(err)) onReadError?.();
        st = null;
      }
      if (st && st.size <= 8 * 1024 * 1024) {
        try {
          parts.push(htmlVisibleText(await readRepoTextFile(abs)));
        } catch (err) {
          rethrowRefusal(err);
          const code = (err as NodeJS.ErrnoException | null)?.code;
          if (typeof code === 'string' && !isInvalidEntryFsErr(err)) onReadError?.();
        }
      }
    }
  }
  return parts.join('\n').slice(0, 100 * 1024);
}

/**
 * Writes a whole bundle at `targetAbs`: every file of `files` plus artifact.yaml
 * (`manifestText`, or none when null), replacing whatever was there. The new bundle is
 * built in a dot-named temp sibling, then swapped in with two renames (the old one is
 * removed afterwards) — a reader sees the old bundle or the new one, never a half.
 */
export async function writeBundleDir(targetAbs: string, files: ReadonlyMap<string, Buffer>, manifestText: string | null): Promise<void> {
  const parent = path.dirname(targetAbs);
  const name = path.basename(targetAbs);
  const tag = randomBytes(6).toString('hex');
  const tmp = path.join(parent, `.${name}.${process.pid}.${tag}.tmp`);
  const old = path.join(parent, `.${name}.${process.pid}.${tag}o.tmp`);
  await mkdirInRepo(parent);
  await spaceFs.mkdir(tmp);
  try {
    for (const [rel, bytes] of files) {
      const abs = path.join(tmp, ...rel.split('/'));
      if (!abs.startsWith(tmp + path.sep)) throw new Error(`unsafe bundle path ${rel}`);
      await spaceFs.mkdir(path.dirname(abs), { recursive: true });
      await spaceFs.writeFile(abs, bytes);
    }
    if (manifestText !== null) await spaceFs.writeFile(path.join(tmp, ARTIFACT_MANIFEST_FILE), manifestText, 'utf8');
  } catch (err) {
    await spaceFs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  try {
    // The swap is tracked per file in cluster mode (server/cluster/lateWrite.ts); staging stays an untracked temp dir.
    await replaceRepoDir(tmp, targetAbs, old);
  } catch (err) {
    await spaceFs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

/** Replaces only artifact.yaml of an existing bundle (atomic file write). */
export async function writeManifestFile(dirAbs: string, text: string): Promise<void> {
  await writeFileAtomic(path.join(dirAbs, ARTIFACT_MANIFEST_FILE), text);
}

/** The bundle as a zip (the manifest included), rooted at `<stem>.artifact/`. */
export async function zipBundle(dirAbs: string): Promise<Buffer> {
  const zip = new JSZip();
  const root = zip.folder(path.basename(dirAbs))!;
  const { files } = await listBundleFiles(dirAbs);
  for (const f of files) {
    const abs = await resolveBundleFile(dirAbs, f.path);
    if (!abs) continue;
    root.file(f.path, await readRepoBytes(abs), { date: new Date(f.mtimeMs) });
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}
