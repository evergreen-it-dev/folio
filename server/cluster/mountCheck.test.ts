import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkMountOptions, inspectMountForPath } from './mountCheck.js';

const NFS_OK = 'rw,relatime,vers=4.1,hard,proto=tcp,acregmin=0,acregmax=0,acdirmin=0,acdirmax=0';
const mounts = (...lines: string[]) => lines.join('\n') + '\n';

describe('inspectMountForPath', () => {
  it('matches on a path segment boundary', () => {
    const text = mounts('/dev/sda1 / ext4 rw 0 0', 'srv:/a /data2 nfs4 rw,soft 0 0', 'srv:/b /data nfs4 ' + NFS_OK + ' 0 0');
    expect(inspectMountForPath('/data/repos', text).mount?.mountpoint).toBe('/data');
    expect(inspectMountForPath('/data/repos', text).findings).toEqual([]);
    expect(inspectMountForPath('/data2/repos', text).findings[0]?.problem).toMatch(/soft/);
    expect(inspectMountForPath('/data', text).mount?.mountpoint).toBe('/data');
  });

  it('takes the last of stacked mounts (autofs + nfs4)', () => {
    const text = mounts('auto.data /data autofs rw 0 0', 'srv:/x /data nfs4 rw,hard 0 0');
    const r = inspectMountForPath('/data/repos', text);
    expect(r.mount?.fstype).toBe('nfs4');
    expect(r.findings.map((f) => f.problem).join()).toMatch(/attribute caching/);
    const reversed = mounts('srv:/x /data nfs4 rw,hard 0 0', 'auto.data /data autofs rw 0 0');
    expect(inspectMountForPath('/data/repos', reversed).mount?.fstype).toBe('autofs');
  });

  it('checks sub-mounts beneath the data dir with the same rules', () => {
    const text = mounts('/dev/sda1 / ext4 rw 0 0', 'srv:/s /data/repos/team nfs rw,hard 0 0');
    const r = inspectMountForPath('/data/repos', text);
    expect(r.subMounts.map((m) => m.mountpoint)).toEqual(['/data/repos/team']);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ mountpoint: '/data/repos/team', severity: 'reject' });
  });

  it('unescapes octal escapes in mountpoints', () => {
    const text = mounts('srv:/x /mnt/my\\040data nfs4 ' + NFS_OK + ' 0 0');
    expect(inspectMountForPath('/mnt/my data/repos', text).mount?.mountpoint).toBe('/mnt/my data');
  });

  it.each([
    ['actimeo=0', 'rw,hard,actimeo=0', 0],
    ['noac', 'rw,hard,noac', 0],
    ['the four ac*=0', NFS_OK, 0],
    ['three of the four ac*=0', 'rw,hard,acregmin=0,acregmax=0,acdirmin=0', 1],
    ['softerr', 'rw,softerr,actimeo=0', 1],
    ['soft', 'rw,soft,actimeo=0', 1],
    ['default caching', 'rw,hard', 1],
    ['lookupcache=pos without zero caching', 'rw,hard,lookupcache=pos', 2],
  ])('NFS/EFS with %s', (_label, opts, n) => {
    expect(inspectMountForPath('/data/repos', mounts(`fs-1.efs.example.com:/ /data nfs4 ${opts} 0 0`)).findings).toHaveLength(n as number);
  });

  it('refuses non-POSIX stores, passes CephFS and local filesystems, warns on unknown FUSE', () => {
    const one = (fstype: string) => inspectMountForPath('/data/repos', mounts(`x /data ${fstype} rw 0 0`)).findings;
    expect(one('cifs')[0]?.severity).toBe('reject');
    expect(one('fuse.s3fs')[0]?.severity).toBe('reject');
    for (const ok of ['ceph', 'fuse.ceph-fuse', 'ext4', 'xfs']) expect(one(ok)).toEqual([]);
    expect(one('fuse.mystery')[0]?.severity).toBe('warn');
  });
});

describe('checkMountOptions', () => {
  it('AC2: throws under enforce, warns under warn, skips when off or /proc/mounts is missing', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-mount-'));
    try {
      const real = await fs.realpath(dir);
      const proc = path.join(dir, 'mounts');
      await fs.writeFile(proc, mounts('/dev/sda1 / ext4 rw 0 0', `srv:/x ${real} nfs4 rw,soft 0 0`));
      await expect(checkMountOptions(path.join(real, 'repos'), 'enforce', proc)).rejects.toThrow(/soft/);
      await expect(checkMountOptions(path.join(real, 'repos'), 'warn', proc)).resolves.toHaveLength(2);
      await expect(checkMountOptions(real, 'off', proc)).resolves.toEqual([]);
      await expect(checkMountOptions(real, 'enforce', path.join(dir, 'none'))).resolves.toEqual([]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('inspects sub-mounts beneath root "/" cleanly', () => {
    const r = inspectMountForPath('/', mounts('/dev/sda1 / ext4 rw 0 0', 'srv:/x /data/repos nfs4 rw,soft 0 0'));
    expect(r.mount?.mountpoint).toBe('/');
    expect(r.subMounts.map((m) => m.mountpoint)).toEqual(['/data/repos']);
    expect(r.findings.some((f) => f.severity === 'reject')).toBe(true);
  });
});
