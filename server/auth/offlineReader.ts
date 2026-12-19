import type { FastifyReply, FastifyRequest } from 'fastify';
import { OFFLINE_READER_ACCOUNT_HEADER } from '../../shared/contracts.js';
import { HttpError } from '../errors.js';

/** The header is a precondition for reading or syncing an offline copy. The route still enforces its usual page permissions. */
export async function bindOfflineReaderAccount(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const expected = request.headers[OFFLINE_READER_ACCOUNT_HEADER];
  if (expected === undefined) return;
  reply.header('Cache-Control', 'private, no-store');
  if (expected !== request.authUser?.id) throw new HttpError(409, 'The offline account has changed.', 'offline_account_changed');
  reply.header(OFFLINE_READER_ACCOUNT_HEADER, expected);
}
