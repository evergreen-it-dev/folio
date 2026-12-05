/** What a failed run shows in the thread: a short, safe reason built from the redacted `detail` and `httpStatus` the server sent. */
export interface RunErrorInfo {
  conversationId: string | null;
  detail?: string;
  httpStatus?: number;
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** The provider's own words after "HTTP 400:", or the whole detail when there is no such prefix. */
function providerWords(detail: string): string {
  const match = /\bHTTP \d{3}:\s*(.+)$/i.exec(detail) ?? /^[^:]{1,60} error:\s*(.+)$/i.exec(detail);
  return (match?.[1] ?? detail).trim();
}

export function runErrorText(t: Translate, error: Pick<RunErrorInfo, 'detail' | 'httpStatus'>): string {
  const { detail, httpStatus } = error;
  if (httpStatus === 401 || httpStatus === 403) return t('assistant.chat.errors.keyRejected');
  if (httpStatus === 404) return t('assistant.chat.errors.modelNotFound');
  if (httpStatus === 429) return t('assistant.chat.errors.rateLimited');
  if (httpStatus !== undefined && httpStatus >= 500) return t('assistant.chat.errors.unavailable', { status: httpStatus });
  if (httpStatus !== undefined && detail) return t('assistant.chat.errors.rejected', { status: httpStatus, detail: providerWords(detail) });
  if (detail) return t('assistant.chat.errors.failedWithDetail', { detail });
  return t('assistant.chat.errors.generic');
}
