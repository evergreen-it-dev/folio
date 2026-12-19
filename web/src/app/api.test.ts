/**
 * Transient-503 fix — a PaaS redeploy briefly 502/503/504s every request
 * while the container restarts (~30-60s window). GET/PUT/DELETE (idempotent)
 * should ride that out via retry inside request(); POST must not (a retried
 * POST could create a duplicate), so it surfaces the ApiError immediately.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCESS_BULK_MAX_CHANGES } from '@shared/contracts';
import { api, ApiError, shouldRetry } from './api';
import { resetConnectivityForTests } from './offline/connectivity';

function jsonResponse(status: number, body: unknown, statusText = ''): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: async () => body,
  } as Response;
}

describe('shouldRetry', () => {
  it('flags only the transient-proxy statuses', () => {
    expect(shouldRetry(502)).toBe(true);
    expect(shouldRetry(503)).toBe(true);
    expect(shouldRetry(504)).toBe(true);
    expect(shouldRetry(500)).toBe(false);
    expect(shouldRetry(404)).toBe(false);
  });
});

describe('request retry (transient 502/503/504 during a redeploy)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('retries a GET after a 503 and returns the data once it succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(503, {}, 'Service Unavailable'))
      .mockResolvedValueOnce(jsonResponse(200, { defaultRepoUrl: 'https://example.com' }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await api.getConfig();

    expect(result).toEqual({ defaultRepoUrl: 'https://example.com' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry into a connection that is known to be down — the answer is already known', async () => {
    resetConnectivityForTests({ state: 'offline' });
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.getConfig()).rejects.toBeInstanceOf(TypeError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resetConnectivityForTests();
  });

  it('does not retry a 503 that carries Retry-After: the app itself says the page is still saving', async () => {
    const response = {
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      headers: new Headers({ 'Retry-After': '5' }),
      json: async () => ({ error: 'the page is still being saved by an editor that just closed; wait a few seconds and try the same call again', code: 'page_saving' }),
    } as unknown as Response;
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.getConfig()).rejects.toMatchObject({ status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry a POST on 503 — throws ApiError immediately', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(503, { error: 'temporarily unavailable' }, 'Service Unavailable'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(api.login('a@example.com', 'pw')).rejects.toThrow(ApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('applyAccessBulk chunking', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('splits batches larger than ACCESS_BULK_MAX_CHANGES and aggregates applied and errors', async () => {
    const changes = Array.from({ length: ACCESS_BULK_MAX_CHANGES + 1 }, (_, i) => ({
      userId: `u-${i}`,
      space: 'acme',
      role: 'viewer' as const,
    }));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(200, {
          applied: [{ userId: 'u-0', space: 'acme', role: 'viewer' }],
          errors: [{ userId: 'u-1', space: 'acme', error: 'user not found' }],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          applied: [{ userId: `u-${ACCESS_BULK_MAX_CHANGES}`, space: 'acme', role: 'viewer' }],
          errors: [],
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const result = await api.applyAccessBulk({ changes, reason: 'copy' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    const secondBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(firstBody.changes).toHaveLength(ACCESS_BULK_MAX_CHANGES);
    expect(secondBody.changes).toHaveLength(1);
    expect(firstBody.reason).toBe('copy');
    expect(secondBody.reason).toBe('copy');
    expect(result.applied).toHaveLength(2);
    expect(result.errors).toEqual([{ userId: 'u-1', space: 'acme', error: 'user not found' }]);
  });

  it('returns partial applied results and records remaining items as errors when a later chunk fails', async () => {
    const changes = Array.from({ length: ACCESS_BULK_MAX_CHANGES + 2 }, (_, i) => ({
      userId: `u-${i}`,
      space: 'acme',
      role: 'viewer' as const,
    }));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(200, {
          applied: [{ userId: 'u-0', space: 'acme', role: 'viewer' }],
          errors: [],
        }),
      )
      .mockResolvedValueOnce(jsonResponse(503, { error: 'service unavailable' }, 'Service Unavailable'));
    vi.stubGlobal('fetch', fetchMock);

    const result = await api.applyAccessBulk({ changes });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.applied).toEqual([{ userId: 'u-0', space: 'acme', role: 'viewer' }]);
    expect(result.errors).toEqual([
      { userId: `u-${ACCESS_BULK_MAX_CHANGES}`, space: 'acme', error: 'service unavailable' },
      { userId: `u-${ACCESS_BULK_MAX_CHANGES + 1}`, space: 'acme', error: 'service unavailable' },
    ]);
  });
});
