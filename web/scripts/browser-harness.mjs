// `npm run test:browser` and `npm run test:fuzz` land here.
// The real-browser editor harness lives in web/harness/, which is not part of this repository's public copy;
// without it there is nothing to run, and that is not an error.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const cli = path.join(import.meta.dirname, '..', 'harness', 'cli.mjs');
if (!fs.existsSync(cli)) {
  console.log('The browser editor harness is not part of this repository; nothing to run.');
  process.exit(0);
}
// The harness reads its command and options from argv exactly as if it had been started directly.
await import(pathToFileURL(cli).href);
