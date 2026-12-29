/** HTTP-aware error. Thrown from storage/collab/route code; caught centrally in index.ts. */
export class HttpError extends Error {
  status: number;
  /** Optional stable machine-readable code, sent next to the message so a client can localize without matching text. */
  code?: string;
  /** Seconds, sent as `Retry-After`: the client should wait, not retry at once. */
  retryAfter?: number;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

/**
 * The file reached disk, but a database update after it in the same storage
 * call failed. A live room treats it as a written file whose marker is not
 * stored yet (collab.ts persistDoc); any other caller sees an ordinary error.
 */
export class FileWrittenError extends Error {
  constructor(cause: unknown) {
    super(`file written, but the index update after it failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'FileWrittenError';
  }
}

/** What the error handler sends for an HttpError: the JSON body and any headers (Retry-After). */
export function httpErrorReply(err: HttpError): { headers: Record<string, string>; body: { error: string; code?: string } } {
  return {
    headers: err.retryAfter !== undefined ? { 'Retry-After': String(err.retryAfter) } : {},
    body: err.code ? { error: err.message, code: err.code } : { error: err.message },
  };
}

/** A page whose closing room is still saving (collab.closingRoomSaved ran out): a 503 that clients must not hammer. */
export const pageSaving = () => {
  const err = new HttpError(503, 'the page is still being saved by an editor that just closed; wait a few seconds and try the same call again', 'page_saving');
  err.retryAfter = 5;
  return err;
};
/** A sync left restricted files set aside (gitRestricted.readyToScan): page files are not moved until they are back. */
export const spaceSettling = () => {
  const err = new HttpError(503, 'the space is still recovering from a git sync; wait a few seconds and try again', 'space_settling');
  err.retryAfter = 5;
  return err;
};
/**
 * An interrupted merge left files that cannot be told from pages of people (git.settleInterruptedMerge: `left`), and the
 * operation would touch one of them, or needs the whole space read. Waiting does not help, so no Retry-After.
 */
export const spaceMergeLeft = () =>
  new HttpError(409, 'an interrupted git merge left this space unfinished, so this cannot be done now; a space administrator can repair it with "Take the version from Git" in the space menu', 'space_merge_left');
export const notFound = (what: string) => new HttpError(404, `${what} not found`);
export const badRequest = (message: string) => new HttpError(400, message);
export const conflict = (message: string) => new HttpError(409, message);
export const unauthorized = (message = 'authentication required') => new HttpError(401, message);
export const forbidden = (message = 'insufficient role') => new HttpError(403, message);
/** Round 9: an invite that's unknown/expired/revoked/exhausted — the token URL "used to work". */
export const gone = (message: string) => new HttpError(410, message);
export const tooManyRequests = (message: string) => new HttpError(429, message);
