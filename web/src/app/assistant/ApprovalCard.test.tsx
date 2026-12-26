// @vitest-environment jsdom
/** The delete approval card: Allow posts the decision, a resolved approval shows its outcome instead of buttons. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import '../i18n/register';
import { ApprovalCard, ApprovalOutcomeLine, approvalOutcomeKind } from './ApprovalCard';
import { applyApprovalEvent } from './runStream';
import type { RunApproval } from './runStream';

beforeAll(async () => {
  await i18next.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const PENDING: RunApproval = {
  approvalId: 'ap1',
  tool: 'folio_table_delete',
  argsPreview: '{"table":"tasks"}',
  argsTruncated: false,
  expiresAt: new Date(Date.now() + 9 * 60_000).toISOString(),
  decision: null,
};

describe('ApprovalCard', () => {
  it('posts the decision when Allow is pressed', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: () => Promise.resolve({ approvalId: 'ap1', decision: 'allow' }), text: () => Promise.resolve('') }) as Response);
    vi.stubGlobal('fetch', fetchMock);
    render(<ApprovalCard runId="run1" approval={PENDING} />);
    expect(screen.getByText('Allow the assistant to delete?')).toBeTruthy();
    expect(screen.getByText(/folio_table_delete/)).toBeTruthy();
    expect(screen.queryByText(/"table"/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Details/ }));
    expect(screen.getByText('{"table":"tasks"}')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/assistant/runs/run1/approvals/ap1');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ decision: 'allow' });
  });

  it('shows the outcome instead of buttons once resolved, also from a replayed list', () => {
    const replayed = applyApprovalEvent(applyApprovalEvent([], { type: 'approval_requested', approvalId: 'ap1', tool: 'folio_table_delete', argsPreview: '{}', expiresAt: PENDING.expiresAt }), {
      type: 'approval_resolved',
      approvalId: 'ap1',
      decision: 'deny',
    });
    render(<ApprovalCard runId="run1" approval={replayed[0]!} />);
    expect(screen.getByText('Denied')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
  });

  it('keeps a request pending until its resolution arrives and treats a repeated request as the same one', () => {
    const requested = { type: 'approval_requested', approvalId: 'ap1', tool: 't', argsPreview: '{}', expiresAt: PENDING.expiresAt } as const;
    const once = applyApprovalEvent([], requested);
    expect(applyApprovalEvent(once, requested)).toBe(once);
    expect(once[0]!.decision).toBeNull();
  });

  it('says when the preview is truncated and shows the list summary outside the collapsed details', () => {
    const cut: RunApproval = { ...PENDING, argsPreview: 'rowIds: 3412 items\n{"id":"t1","rowIds":["a","b"', argsTruncated: true };
    render(<ApprovalCard runId="run1" approval={cut} />);
    expect(screen.getByText('rowIds: 3412 items')).toBeTruthy();
    expect(screen.getByText(/Preview truncated/)).toBeTruthy();
    expect(screen.queryByText(/"id":"t1"/)).toBeNull();
  });

  it('shows no truncation note for a complete preview', () => {
    render(<ApprovalCard runId="run1" approval={PENDING} />);
    expect(screen.queryByText(/Preview truncated/)).toBeNull();
  });

  it('keeps a compact outcome line for allowed, denied and expired approvals after the run', () => {
    const allowed: RunApproval = { ...PENDING, argsPreview: 'rowIds: 2 items\n{"rowIds":["a","b"]}', decision: 'allow', resolvedAt: Date.now() };
    const denied: RunApproval = { ...PENDING, approvalId: 'ap2', decision: 'deny', resolvedAt: Date.now() };
    const timedOut: RunApproval = { ...PENDING, approvalId: 'ap3', decision: 'deny', resolvedAt: Date.parse(PENDING.expiresAt) + 5 };
    const unanswered: RunApproval = { ...PENDING, approvalId: 'ap4' };
    expect([allowed, denied, timedOut, unanswered].map(approvalOutcomeKind)).toEqual(['allowed', 'denied', 'expired', 'expired']);
    render(
      <>
        <ApprovalOutcomeLine approval={allowed} />
        <ApprovalOutcomeLine approval={denied} />
        <ApprovalOutcomeLine approval={unanswered} />
      </>,
    );
    expect(screen.getByText('Deletion allowed: folio_table_delete (rows: 2)')).toBeTruthy();
    expect(screen.getByText('Deletion denied: folio_table_delete')).toBeTruthy();
    expect(screen.getByText('Request expired: folio_table_delete')).toBeTruthy();
  });

  it('renders a multi-list summary without backtracking on unusual argument names', () => {
    const valid: RunApproval = {
      ...PENDING,
      argsPreview: 'rowIds: 2 items, extra: 3 items\n{"rowIds":["a","b"],"extra":[1,2,3]}',
    };
    render(<ApprovalCard runId="run1" approval={valid} />);
    expect(screen.getByText('rowIds: 2 items, extra: 3 items')).toBeTruthy();
    cleanup();

    const prefix = Array.from({ length: 26 }, (_, i) => `k${i}: 0 items`).join(', ');
    const ordinary = `${prefix}, last: 0 items\n{}`;
    const odd = `${prefix}, last[: 0 items\n{}`;
    const drawMs = (argsPreview: string) => {
      const start = performance.now();
      render(<ApprovalCard runId="run1" approval={{ ...PENDING, argsPreview }} />);
      const ms = Math.round(performance.now() - start);
      expect(screen.getByRole('button', { name: 'Allow' })).toBeTruthy();
      cleanup();
      return ms;
    };
    drawMs(ordinary);
    const ordinaryMs = drawMs(ordinary);
    const oddMs = Math.min(drawMs(odd), drawMs(odd));
    expect(oddMs, `drawn in ${oddMs} ms, control ${ordinaryMs} ms`).toBeLessThan(Math.max(500, 5 * ordinaryMs));
  }, 60_000);
});
