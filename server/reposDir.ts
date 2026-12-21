import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/** data/repos: one git working tree per space. Its own module so cluster code can use it without importing storage.ts. */
export const REPOS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'repos');
