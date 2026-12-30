/**
 * Which space the current request or task works for (issue #39, docs/HANDOFF.md). No mode requires a context today:
 * `off` and `hot-standby` have one writer for all spaces, so assertSpaceContextAllowed lets everything pass. A mode that
 * gives each space its own writer turns the check on with requireSpaceContext, and its callers stay as they are.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { PathLike } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileWrittenError, HttpError } from '../errors.js';
import { REPOS_DIR } from '../reposDir.js';

/**
 * This process may not write to `space` (any more). The client asks again and reaches the one that may. The message is
 * sent to a client that may not know the space: its name goes only into `space` and `detail`, for the server's log.
 */
export class SpaceOwnershipLostError extends HttpError {
  readonly space: string;
  readonly detail?: string;

  constructor(space: string, detail?: string) {
    super(503, 'space is moving to another server, try again', 'space_ownership_lost');
    this.name = 'SpaceOwnershipLostError';
    this.space = space;
    this.detail = detail;
    this.retryAfter = 2;
  }
}

/** First in a `catch` that takes a failure for "no such file": a space refusal (`SpaceOwnershipLostError`) says nothing about the files. */
export function rethrowRefusal(err: unknown): void {
  if (err instanceof SpaceOwnershipLostError) throw err;
}

/** For `.catch(...)`: `value` for any failure except a space refusal (`SpaceOwnershipLostError`). */
export function unlessRefused<T>(value: T): (err: unknown) => T {
  return (err) => {
    rethrowRefusal(err);
    return value;
  };
}

/** `none`: work that belongs to no space. `creating`: the space has no owner yet. */
export type SpaceContext = { kind: 'none' } | { kind: 'space'; space: string } | { kind: 'creating'; space: string };

const contextAls = new AsyncLocalStorage<SpaceContext>();
let required = false;

export function requireSpaceContext(on: boolean): void {
  required = on;
}

export function runWithSpaceContext<T>(ctx: SpaceContext, fn: () => T): T {
  return contextAls.run(ctx, fn);
}

export function assertSpaceContextAllowed(space: string): void {
  if (!required) return;
  const ctx = contextAls.getStore();
  if (!ctx || ctx.kind === 'none' || ctx.space !== space) {
    const where = !ctx ? 'outside a space context' : ctx.kind === 'none' ? 'in a context without a space' : `in the context of space "${ctx.space}"`;
    throw new SpaceOwnershipLostError(space, `used ${where}`);
  }
}

function pathString(abs: PathLike): string {
  if (typeof abs === 'string') return abs;
  if (Buffer.isBuffer(abs)) return abs.toString('utf8');
  return fileURLToPath(abs);
}

/** The space whose repository `abs` is, or is in; null for a path outside data/repos. */
export function spaceSlugForPath(abs: PathLike): string | null {
  const [slug] = path.relative(REPOS_DIR, path.resolve(pathString(abs))).split(path.sep);
  return slug && slug !== '..' && !path.isAbsolute(slug) ? slug : null;
}

/** Before a space's repository is read or changed, by spaceFs.ts or by git. A path outside data/repos passes. */
export function assertPathAllowed(abs: PathLike): void {
  const space = spaceSlugForPath(abs);
  if (space) assertSpaceContextAllowed(space);
}

/**
 * A write whose file is on disk but whose index update was refused because the space moved is for the client the refusal
 * itself: 503 and Retry-After. Any other cause, an HttpError included, stays the internal error it is.
 */
export function unwrapFileWrittenError(err: unknown): unknown {
  return err instanceof FileWrittenError && err.cause instanceof SpaceOwnershipLostError ? err.cause : err;
}
