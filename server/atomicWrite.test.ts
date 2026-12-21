/**
 * atomicWrite.ts on its own: the error paths (full disk, failed rename, no hard
 * links) leave the target as it was and no temp file behind, and concurrent
 * exclusive writers of one name each get their own file.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const failures = vi.hoisted(() => ({ writeFile: null as NodeJS.ErrnoException | null, rename: null as NodeJS.ErrnoException | null, link: null as NodeJS.ErrnoException | null }));
const tempWrites = vi.hoisted(() => [] as string[]);

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    writeFile: (async (file: string, ...rest: unknown[]) => {
      tempWrites.push(path.basename(String(file)));
      if (failures.writeFile) {
        await (real.writeFile as (...a: unknown[]) => Promise<void>)(file, 'partial'); // a half-written temp, like a real ENOSPC
        throw failures.writeFile;
      }
      return (real.writeFile as (...a: unknown[]) => Promise<void>)(file, ...rest);
    }) as typeof real.writeFile,
    rename: (async (from: string, to: string) => {
      if (failures.rename) throw failures.rename;
      return real.rename(from, to);
    }) as typeof real.rename,
    link: (async (from: string, to: string) => {
      if (failures.link) throw failures.link;
      return real.link(from, to);
    }) as typeof real.link,
  };
});

const fs = await import('node:fs/promises');
const { isAtomicTempName, writeFileAtomic, writeFileAtomicExclusive } = await import('./atomicWrite.js');

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-atomic-'));
  failures.writeFile = failures.rename = failures.link = null;
  tempWrites.length = 0;
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('writeFileAtomic', () => {
  it('ENOSPC mid-write: throws, the target keeps its old bytes, no temp file is left', async () => {
    const target = path.join(dir, 'board.excalidraw.svg');
    await fs.writeFile(target, 'old');
    failures.writeFile = errno('ENOSPC');
    await expect(writeFileAtomic(target, Buffer.from('new and longer'))).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(await fs.readFile(target, 'utf8')).toBe('old');
    expect(await fs.readdir(dir)).toEqual(['board.excalidraw.svg']);
  });

  it('a failed rename: throws, the target keeps its old bytes, no temp file is left', async () => {
    const target = path.join(dir, 'board.excalidraw.svg');
    await fs.writeFile(target, 'old');
    failures.rename = errno('EIO');
    await expect(writeFileAtomic(target, 'new')).rejects.toMatchObject({ code: 'EIO' });
    expect(await fs.readFile(target, 'utf8')).toBe('old');
    expect(await fs.readdir(dir)).toEqual(['board.excalidraw.svg']);
  });

  it('writes through a temp name git and scanSpace recognise', async () => {
    await writeFileAtomic(path.join(dir, 'a.png'), Buffer.from([1, 2, 3]));
    expect(tempWrites).toHaveLength(1);
    expect(isAtomicTempName(tempWrites[0])).toBe(true);
    expect(await fs.readFile(path.join(dir, 'a.png'))).toEqual(Buffer.from([1, 2, 3]));
  });

  it('handles valid long ASCII and multibyte UTF-8 filenames without ENAMETOOLONG', async () => {
    const longAscii = `${'a'.repeat(236)}.png`; // 240 bytes
    const longUtf8 = `${'д'.repeat(115)}.png`; // 234 UTF-8 bytes
    await writeFileAtomic(path.join(dir, longAscii), Buffer.from('ascii'));
    await writeFileAtomic(path.join(dir, longUtf8), Buffer.from('utf8'));
    expect(await fs.readFile(path.join(dir, longAscii), 'utf8')).toBe('ascii');
    expect(await fs.readFile(path.join(dir, longUtf8), 'utf8')).toBe('utf8');
    for (const t of tempWrites) {
      expect(isAtomicTempName(t), t).toBe(true);
      expect(Buffer.byteLength(t, 'utf8')).toBeLessThanOrEqual(255);
    }
  });
});

describe('writeFileAtomicExclusive', () => {
  it.each(['link', 'rename'])('concurrent writers keep all files and bytes with %s', async (method) => {
    if (method === 'rename') failures.link = errno('EPERM');
    const payloads = Array.from({ length: 6 }, (_, i) => Buffer.from(`payload ${i} `.repeat(1000)));
    const results = await Promise.all(payloads.map((p) => writeFileAtomicExclusive(dir, 'My-Diagram', '.png', p)));
    const names = results.map((r) => r.name);
    expect(new Set(names).size).toBe(6);
    expect([...names].sort()).toEqual(['My-Diagram-2.png', 'My-Diagram-3.png', 'My-Diagram-4.png', 'My-Diagram-5.png', 'My-Diagram-6.png', 'My-Diagram.png']);
    for (const [i, r] of results.entries()) expect(await fs.readFile(r.absPath)).toEqual(payloads[i]);
    expect((await fs.readdir(dir)).sort()).toEqual([...names].sort());
  });

  it('never replaces an existing file', async () => {
    await fs.writeFile(path.join(dir, 'x.png'), 'mine');
    const r = await writeFileAtomicExclusive(dir, 'x', '.png', Buffer.from('theirs'));
    expect(r.name).toBe('x-2.png');
    expect(await fs.readFile(path.join(dir, 'x.png'), 'utf8')).toBe('mine');
  });

  it('ENOSPC mid-write: throws, creates no target, leaves no temp file', async () => {
    failures.writeFile = errno('ENOSPC');
    await expect(writeFileAtomicExclusive(dir, 'x', '.png', Buffer.from('bytes'))).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('an unexpected link error: throws, creates no target, leaves no temp file', async () => {
    failures.link = errno('EIO');
    await expect(writeFileAtomicExclusive(dir, 'x', '.png', Buffer.from('bytes'))).rejects.toMatchObject({ code: 'EIO' });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('without hard links (EPERM) falls back to rename, still skipping taken names', async () => {
    await fs.writeFile(path.join(dir, 'x.png'), 'mine');
    failures.link = errno('EPERM');
    const r = await writeFileAtomicExclusive(dir, 'x', '.png', Buffer.from('theirs'));
    expect(r.name).toBe('x-2.png');
    expect(await fs.readFile(r.absPath, 'utf8')).toBe('theirs');
    expect(await fs.readFile(path.join(dir, 'x.png'), 'utf8')).toBe('mine');
    expect((await fs.readdir(dir)).sort()).toEqual(['x-2.png', 'x.png']);
  });

  it('temp names match isAtomicTempName, even for an empty or dotted name, and normalizes empty stems', async () => {
    const r1 = await writeFileAtomicExclusive(dir, 'x', '.png', Buffer.from('a'));
    const r2 = await writeFileAtomicExclusive(dir, '', '', Buffer.from('b'));
    const r3 = await writeFileAtomicExclusive(dir, '', '.png', Buffer.from('c'));
    const r4 = await writeFileAtomicExclusive(dir, '.hidden', '', Buffer.from('d'));
    expect(r1.name).toBe('x.png');
    expect(r2.name).toBe('asset');
    expect(r3.name).toBe('asset.png');
    expect(r4.name).toBe('.hidden');
    expect(tempWrites).toHaveLength(4);
    for (const t of tempWrites) expect(isAtomicTempName(t), t).toBe(true);
  });

  it('handles valid long ASCII and multibyte UTF-8 stems without ENAMETOOLONG', async () => {
    const longAscii = await writeFileAtomicExclusive(dir, 'a'.repeat(236), '.png', Buffer.from('ascii'));
    const longUtf8 = await writeFileAtomicExclusive(dir, 'д'.repeat(115), '.png', Buffer.from('utf8'));
    expect(longAscii.name).toBe(`${'a'.repeat(236)}.png`);
    expect(longUtf8.name).toBe(`${'д'.repeat(115)}.png`);
    expect(await fs.readFile(longAscii.absPath, 'utf8')).toBe('ascii');
    expect(await fs.readFile(longUtf8.absPath, 'utf8')).toBe('utf8');
    for (const t of tempWrites) {
      expect(isAtomicTempName(t), t).toBe(true);
      expect(Buffer.byteLength(t, 'utf8')).toBeLessThanOrEqual(255);
    }
  });
});
