import type { FastifyReply, FastifyRequest } from 'fastify';
import { SpaceOwnershipLostError, unwrapFileWrittenError } from './cluster/spaceContext.js';
import { HttpError, httpErrorReply } from './errors.js';

/** The answer to anything a route throws. */
export function sendError(thrown: unknown, request: FastifyRequest, reply: FastifyReply): void {
  const err = unwrapFileWrittenError(thrown);
  if (err instanceof SpaceOwnershipLostError) request.log.warn({ space: err.space, detail: err.detail }, err.message);
  if (err instanceof HttpError) {
    const { headers, body } = httpErrorReply(err);
    reply.headers(headers).status(err.status).send(body);
    return;
  }
  const message = err instanceof Error ? err.message : 'invalid request';
  // fastify's own body/schema validation errors carry a `validation` array.
  if ((err as { validation?: unknown }).validation) {
    reply.status(400).send({ error: message });
    return;
  }
  // Fastify's own built-in errors (malformed JSON body, unsupported media type,
  // payload too large, etc. — e.g. FST_ERR_CTP_INVALID_JSON_BODY) already carry
  // the right client-error status on `statusCode`; respect it instead of
  // reporting every non-HttpError as a misleading 500.
  const fastifyStatus = (err as { statusCode?: number }).statusCode;
  if (fastifyStatus && fastifyStatus >= 400 && fastifyStatus < 500) {
    reply.status(fastifyStatus).send({ error: message });
    return;
  }
  request.log.error(err);
  reply.status(500).send({ error: 'internal server error' });
}
