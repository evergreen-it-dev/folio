/**
 * Refuses (or warns about) a data volume whose mount cannot give two pods a coherent view of the same files:
 * NFS with attribute caching or `soft`, and non-POSIX network/object-store filesystems.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { MountCheckMode } from './config.js';

export interface MountEntry {
  mountpoint: string;
  fstype: string;
  options: string[];
}

export interface MountFinding {
  mountpoint: string;
  fstype: string;
  problem: string;
  /** 'reject': refused under `enforce`. 'warn': always only a warning. */
  severity: 'reject' | 'warn';
}

const UNSUPPORTED = new Set(['cifs', 'smb3', 'smbfs', 'fuse.s3fs', 'fuse.gcsfuse', 'fuse.rclone', 'fuse.goofys', 'fuse.ossfs']);
const PASSING = new Set(['ceph', 'fuse.ceph', 'fuse.ceph-fuse', 'ext4', 'ext3', 'xfs', 'btrfs', 'zfs', 'overlay', 'tmpfs', 'apfs']);
const NETWORK = new Set(['9p', 'afs', 'glusterfs', 'fuse.glusterfs', 'lustre', 'gpfs', 'beegfs', 'virtiofs', 'fuse.sshfs', 'davfs', 'fuse.davfs2', 'ncpfs']);

function unescapeMountField(s: string): string {
  return s.replace(/\\([0-7]{3})/g, (_m, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

export function parseProcMounts(text: string): MountEntry[] {
  const out: MountEntry[] = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 4) continue;
    out.push({ mountpoint: unescapeMountField(fields[1]!), fstype: fields[2]!, options: fields[3]!.split(',') });
  }
  return out;
}

function nfsFindings(m: MountEntry): MountFinding[] {
  const opts = new Set(m.options);
  const findings: MountFinding[] = [];
  const reject = (problem: string) => findings.push({ mountpoint: m.mountpoint, fstype: m.fstype, problem, severity: 'reject' });
  if (opts.has('soft') || opts.has('softerr')) reject('mounted soft or softerr (a hard mount is required)');
  // Linux nfs_show_options prints actimeo=0 as the four ac*=0 options.
  const noAttrCache = opts.has('actimeo=0') || opts.has('noac') || ['acregmin=0', 'acregmax=0', 'acdirmin=0', 'acdirmax=0'].every((o) => opts.has(o));
  if (!noAttrCache) reject('attribute caching is on (requires actimeo=0, noac, or acregmin=0,acregmax=0,acdirmin=0,acdirmax=0)');
  if (!noAttrCache && m.options.some((o) => o === 'lookupcache=all' || o === 'lookupcache=pos' || o === 'lookupcache=positive')) {
    reject('lookup caching without zero attribute caching');
  }
  return findings;
}

export function findingsForMount(m: MountEntry): MountFinding[] {
  if (m.fstype === 'nfs' || m.fstype === 'nfs4') return nfsFindings(m);
  if (UNSUPPORTED.has(m.fstype)) return [{ mountpoint: m.mountpoint, fstype: m.fstype, problem: 'unsupported filesystem (no POSIX rename/visibility guarantees)', severity: 'reject' }];
  if (PASSING.has(m.fstype)) return [];
  if (m.fstype.startsWith('fuse.') || NETWORK.has(m.fstype)) {
    return [{ mountpoint: m.mountpoint, fstype: m.fstype, problem: 'unknown network or FUSE filesystem: coherence between pods is not verified', severity: 'warn' }];
  }
  return [];
}

function covers(mp: string, target: string): boolean {
  return target === mp || mp === '/' || target.startsWith(`${mp}/`);
}

/** The mount holding `targetPath` (longest mountpoint, last entry on a tie) plus every mount strictly beneath it. */
export function inspectMountForPath(targetPath: string, procMountsText: string): { mount: MountEntry | null; subMounts: MountEntry[]; findings: MountFinding[] } {
  const target = targetPath.length > 1 ? targetPath.replace(/\/+$/, '') : targetPath;
  const mounts = parseProcMounts(procMountsText);
  let mount: MountEntry | null = null;
  for (const m of mounts) {
    if (!covers(m.mountpoint, target)) continue;
    if (!mount || m.mountpoint.length >= mount.mountpoint.length) mount = m;
  }
  const prefix = target === '/' ? '/' : `${target}/`;
  const subMounts = mounts.filter((m) => m.mountpoint !== target && m.mountpoint.startsWith(prefix));
  const findings = [mount, ...subMounts].flatMap((m) => (m ? findingsForMount(m) : []));
  return { mount, subMounts, findings };
}

async function nearestExisting(p: string): Promise<string> {
  let cur = path.resolve(p);
  for (;;) {
    try {
      return await fs.realpath(cur);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return cur;
      cur = parent;
    }
  }
}

/** Boot check of the data volume. Throws under `enforce` on a rejected mount; logs otherwise. */
export async function checkMountOptions(dir: string, mode: MountCheckMode, procMountsPath = '/proc/mounts'): Promise<MountFinding[]> {
  if (mode === 'off') return [];
  let text: string;
  try {
    text = await fs.readFile(procMountsPath, 'utf8');
  } catch {
    // eslint-disable-next-line no-console
    console.info(`[cluster] ${procMountsPath} is not readable on this host: mount options of ${dir} are not checked`);
    return [];
  }
  const target = await nearestExisting(dir);
  const { findings } = inspectMountForPath(target, text);
  const describe = (f: MountFinding) => `${f.mountpoint} (${f.fstype}): ${f.problem}`;
  const rejected = findings.filter((f) => f.severity === 'reject');
  if (rejected.length > 0 && mode === 'enforce') {
    throw new Error(`[cluster] the data volume at ${target} is not safe for hot standby:\n  ${rejected.map(describe).join('\n  ')}\n(set FOLIO_CLUSTER_MOUNT_CHECK=warn to start anyway)`);
  }
  for (const f of findings) console.warn(`[cluster] data volume warning: ${describe(f)}`);
  return findings;
}
