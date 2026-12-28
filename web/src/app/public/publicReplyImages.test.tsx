// @vitest-environment jsdom
/**
 * The answer on a public site, through the real <Markdown>: a page of the site can ask the model for something whose
 * address carries the visitor's question. Nothing in an answer may be fetched from another host without a click.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import i18next from 'i18next';
import type { PublicSiteInfo } from '@shared/contracts';
import { PublicAskPanel } from './PublicAskPanel';

const SITE = { space: 'docs', name: 'Docs', allowAssistant: true, mode: 'path', homePageId: 'p1', instanceUrl: 'https://folio.example.com' } as PublicSiteInfo;
const REMOTE = 'https://collector.example/p.png?d=my-question';

beforeAll(async () => {
  await i18next.changeLanguage('en');
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

/** Opens the panel on a remembered conversation whose answer is `content`; returns the bubble. */
async function answer(content: string) {
  localStorage.setItem('folio:public-ask:docs', JSON.stringify({ conversationId: 'c1', guestToken: 't1' }));
  sessionStorage.setItem('folio:public-ask-open:docs', '1');
  vi.stubGlobal('fetch', async () => {
    const messages = [{ id: 'm1', role: 'user', content: 'my question', createdAt: '2026-10-13T10:00:00Z' }, { id: 'm2', role: 'assistant', content: `Answer.\n\n${content}`, createdAt: '2026-10-13T10:00:01Z' }];
    return new Response(JSON.stringify({ messages, activeRunId: null }), { headers: { 'content-type': 'application/json' } });
  });
  render(<MemoryRouter><PublicAskPanel site={SITE} /></MemoryRouter>);
  await waitFor(() => expect(screen.getByRole('log').textContent).toContain('Answer.'));
  return { log: screen.getByRole('log') };
}

const fetched = (root: HTMLElement) =>
  [...root.querySelectorAll('img, source, video, audio, iframe, embed, object, image')]
    .flatMap((el) => ['src', 'srcset', 'poster', 'data', 'href'].map((name) => el.getAttribute(name)))
    .filter((url): url is string => Boolean(url));

describe('images in an answer on a public site', () => {
  it.each([
    ['Markdown', `![chart](${REMOTE})`],
    ['raw HTML', `<img src="${REMOTE}" alt="chart">`],
    ['a picture in raw HTML', `<picture><source srcset="${REMOTE}"><img src="${REMOTE}" alt="chart"></picture>`],
  ])('%s: a remote image is a link', async (_name, content) => {
    const { log } = await answer(content);
    expect(fetched(log)).toEqual([]);
    const link = [...log.querySelectorAll('a')].find((a) => a.textContent === 'chart')!;
    expect([link.getAttribute('href'), link.target]).toEqual([REMOTE, '_blank']);
  });

  it('draws the images stored in Folio', async () => {
    const { log } = await answer('![plan](assets/plan.png)');
    expect(fetched(log)).toEqual(['/files/docs/assets/plan.png']);
  });

  it.each([
    ['mermaid', `flowchart LR\n  A@{ img: "${REMOTE}" }`],
    ['base', 'views:\n  - type: cards\n    name: W\n    image: poster'],
  ])('shows a %s block as code: it can name images', async (lang, code) => {
    const { log } = await answer(`\`\`\`${lang}\n${code}\n\`\`\``);
    expect(log.querySelector('pre code')?.textContent).toContain(code.split('\n')[0]);
  });

  it.each(['![[Other note]]', '<div data-folio-embed="p9">Other note</div>'])('does not embed another page: %s', async (content) => {
    const { log } = await answer(content);
    await act(async () => {}); // an embedded page is put in by an effect
    expect(log.textContent).toContain('Other note');
    expect([...log.querySelectorAll('[data-folio-embed] *')]).toEqual([]);
  });
});
