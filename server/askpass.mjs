#!/usr/bin/env node
// git's GIT_ASKPASS helper, part of the image: git runs it as `askpass.mjs "Username for 'https://host': "`
// (then "Password for ..."). It must stay executable (mode 755 in the repository).
//
// The token comes in FOLIO_ONEOFF_TOKEN, set by server/git.ts on the environment of one git process: never in argv,
// a log, .git/config or a file. FOLIO_ASKPASS_ERROR comes instead when the space has a token Folio cannot use; it is
// said only when git really asks, so a repository that needs no token keeps working.
//
// Host guard: the answer goes only to the host the repository lives on. git names the asking host in the prompt; the
// expected one is FOLIO_ASKPASS_HOST (clone, probes: the URL is known up front) or, inside an existing clone, the host
// of its remote.origin.url. A remote that redirects elsewhere, a prompt without a host, or an unknown expected host
// gets an empty answer, never the token.
import { execFileSync } from 'node:child_process';

const prompt = process.argv[2] ?? '';

function hostOf(url) {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

function expectedHost() {
  const fromEnv = (process.env.FOLIO_ASKPASS_HOST ?? '').toLowerCase();
  if (fromEnv) return fromEnv;
  try {
    return hostOf(execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim());
  } catch {
    return '';
  }
}

const askedHost = hostOf(/'([^']*)'/.exec(prompt)?.[1] ?? '');
if (askedHost && askedHost === expectedHost()) {
  if (process.env.FOLIO_ONEOFF_TOKEN) {
    process.stdout.write(/username/i.test(prompt) ? 'x-access-token' : process.env.FOLIO_ONEOFF_TOKEN);
  } else if (process.env.FOLIO_ASKPASS_ERROR) {
    process.stderr.write(`Folio: ${process.env.FOLIO_ASKPASS_ERROR}\n`);
    process.exitCode = 1;
  }
}
