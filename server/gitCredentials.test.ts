import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { __setCredentialsFileForTests, hasSpaceToken, removeSpaceToken, setSpaceToken } from './gitCredentials.js';

describe('git credentials store', () => {
  let dir: string;
  let file: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-creds-'));
    file = path.join(dir, 'git-credentials.json');
    __setCredentialsFileForTests(file);
  });

  afterAll(async () => {
    __setCredentialsFileForTests(null);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('concurrent mutations never drop each other: the file ends with both changes, 0600, no temp file left', async () => {
    for (let i = 0; i < 5; i++) {
      await fs.writeFile(file, JSON.stringify({ a: { token: 'old' } }));
      await Promise.all([removeSpaceToken('a'), setSpaceToken('b', 'x')]);
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ b: { token: 'x' } });
    }
    expect(await hasSpaceToken('a')).toBe(false);
    expect(await hasSpaceToken('b')).toBe(true);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(dir)).toEqual(['git-credentials.json']);
  });
});
