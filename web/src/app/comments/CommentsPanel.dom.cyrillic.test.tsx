// @vitest-environment jsdom
/**
 * The Cyrillic case of CommentsPanel.dom.test.tsx: a Cyrillic letter in front of `@` is mid-word,
 * so the mention is not styled.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import type { CommentThread } from '@shared/comments';
import { CommentsPanel } from './CommentsPanel';
import { useCommentActions } from './usePageComments';
import '../i18n/register';

beforeAll(async () => {
  await i18next.changeLanguage('en');
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 204, statusText: '', json: async () => ({}) }) as Response));
});

afterEach(() => {
  cleanup();
});

const author = { id: 'me', name: 'Me', username: 'me' };
const at = new Date(Date.now() - 5 * 60_000).toISOString();

function Harness({ openThreads }: { openThreads: CommentThread[] }) {
  const actions = useCommentActions('p1', null);
  return (
    <CommentsPanel
      openThreads={openThreads}
      resolvedThreads={[]}
      anchors={new Map()}
      draft={null}
      meId="me"
      canComment
      canModerate={false}
      activeId={null}
      focus={null}
      actions={actions}
      onHover={() => {}}
      onSelect={() => {}}
      onDraftDone={() => {}}
      onClose={() => {}}
    />
  );
}

describe('CommentsPanel: Cyrillic text', () => {
  it('does not style a mention after a Cyrillic letter, only a real one', () => {
    const body = 'привіт@ann ми@bob (@dan)';
    const t: CommentThread = {
      id: 't2',
      pageId: 'p1',
      anchorFrom: 'a',
      anchorTo: 'b',
      quotedText: 'quote of t2',
      target: null,
      status: 'open',
      createdBy: author,
      createdAt: at,
      resolvedBy: null,
      resolvedAt: null,
      comments: [{ id: 't2-c1', threadId: 't2', author, body, createdAt: at, editedAt: null }],
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Harness openThreads={[t]} />
      </QueryClientProvider>,
    );
    const styled = [...document.querySelectorAll('p span.font-medium')].map((el) => el.textContent);
    expect(styled).toEqual(['@dan']);
    expect(document.querySelector('p span.font-medium')?.closest('p')?.textContent).toBe(body);
  });
});
