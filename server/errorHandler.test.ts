import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { assertSpaceContextAllowed, requireSpaceContext, SpaceOwnershipLostError } from './cluster/spaceContext.js';
import { sendError } from './errorHandler.js';
import { FileWrittenError, HttpError, pageSaving, spaceSettling } from './errors.js';

async function answerTo(err: Error, log?: (line: string) => void) {
  const app = Fastify(log ? { logger: { level: 'warn', stream: { write: log } } } : {});
  app.setErrorHandler(sendError);
  app.get('/', () => {
    throw err;
  });
  const reply = await app.inject('/');
  await app.close();
  return { status: reply.statusCode, retryAfter: reply.headers['retry-after'], body: reply.json() as { error: string; code?: string } };
}

describe('the answer to a save whose file was written and whose index update failed', () => {
  it('is 503 with Retry-After when the space moved to another server', async () => {
    const lost = new SpaceOwnershipLostError('team');
    expect(await answerTo(new FileWrittenError(lost))).toEqual({ status: 503, retryAfter: '2', body: { error: lost.message, code: 'space_ownership_lost' } });
    expect(await answerTo(lost)).toMatchObject({ status: 503, retryAfter: '2' });
  });

  it('does not name the space, which the client may not know', async () => {
    requireSpaceContext(true);
    let refused: unknown;
    try {
      assertSpaceContextAllowed('secret-plans');
    } catch (err) {
      refused = err;
    } finally {
      requireSpaceContext(false);
    }
    expect(refused).toMatchObject({ space: 'secret-plans', detail: 'used outside a space context' });
    for (const err of [refused as Error, new SpaceOwnershipLostError('secret-plans'), new FileWrittenError(refused)]) {
      const lines: string[] = [];
      const reply = await answerTo(err, (line) => lines.push(line));
      expect(reply).toEqual({ status: 503, retryAfter: '2', body: { error: 'space is moving to another server, try again', code: 'space_ownership_lost' } });
      // The log does, once.
      const { detail } = (err instanceof FileWrittenError ? err.cause : err) as SpaceOwnershipLostError;
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toMatchObject({ space: 'secret-plans', ...(detail && { detail }), msg: 'space is moving to another server, try again' });
    }
    const lines: string[] = [];
    await answerTo(pageSaving(), (line) => lines.push(line));
    expect(lines).toEqual([]);
  });

  it('is 500 for any other cause, another 503 included', async () => {
    for (const cause of [new Error('sql error'), pageSaving(), new HttpError(503, 'busy'), 'text', undefined]) {
      expect(await answerTo(new FileWrittenError(cause))).toEqual({ status: 500, retryAfter: undefined, body: { error: 'internal server error' } });
    }
  });

  it('leaves the other errors as they were', async () => {
    expect(await answerTo(new HttpError(503, 'busy', 'busy_code'))).toEqual({ status: 503, retryAfter: undefined, body: { error: 'busy', code: 'busy_code' } });
    expect(await answerTo(pageSaving())).toMatchObject({ status: 503, retryAfter: '5', body: { code: 'page_saving' } });
    expect(await answerTo(spaceSettling())).toMatchObject({ status: 503, retryAfter: '5', body: { code: 'space_settling' } });
    expect(await answerTo(Object.assign(new Error('caused'), { cause: new SpaceOwnershipLostError('team') }))).toMatchObject({ status: 500 });
  });
});
