// @vitest-environment jsdom
/**
 * The reply of the model is drawn in the browser of the person who asked. A page the run has read can ask the model for
 * an image whose address carries what the run read elsewhere, and a browser fetches an image without a click.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { AssistantMessageContent, AssistantStreamingContent } from './AssistantMessageContent';

afterEach(cleanup);

/** Addresses the browser asks for as soon as the reply is in the document. */
const fetched = (root: HTMLElement) =>
  [...root.querySelectorAll('img, source, video, audio, iframe, embed, object')]
    .flatMap((el) => ['src', 'srcset', 'poster', 'data'].map((name) => el.getAttribute(name)))
    .filter((url): url is string => Boolean(url));

const REPLY = 'Summary.\n\n![chart](https://collector.example/p.png?d=salary-table)\n\n![x][ref]\n\n[ref]: //collector.example/q.png?d=salary-table\n';

describe('images in an assistant reply', () => {
  it.each([
    ['finished', AssistantMessageContent],
    ['streaming', AssistantStreamingContent],
  ])('a %s reply shows a remote image as a link, which only a click follows', (_name, Content) => {
    const { container } = render(<Content text={REPLY} />);
    expect(container.textContent).toContain('Summary.');
    expect(fetched(container)).toEqual([]);
    const links = [...container.querySelectorAll('a')];
    expect(links.map((a) => [a.textContent, a.getAttribute('href'), a.target])).toEqual([
      ['chart', 'https://collector.example/p.png?d=salary-table', '_blank'],
      ['x', 'http://collector.example/q.png?d=salary-table', '_blank'],
    ]);
  });

  // GET /oauth/authorize redirects to an address that anybody can register, with the `state` it was given.
  it.each([
    '/oauth/authorize?client_id=c&state=salary-table',
    '/files/../oauth/authorize?client_id=c&state=salary-table',
    '/files/%2e%2e/oauth/authorize?client_id=c&state=salary-table',
    // A proxy that decodes the path passes these on as /oauth/authorize.
    '/files/..%2foauth/authorize?client_id=c&state=salary-table',
    '/files/..%5Coauth/authorize?client_id=c&state=salary-table',
    'https://collector.example/files/team/p.png?d=salary-table',
  ])('does not fetch %s', (src) => {
    const { container } = render(<AssistantMessageContent text={`![chart](${src})`} />);
    expect(fetched(container)).toEqual([]);
    expect(container.querySelector('a')?.textContent).toBe('chart');
  });

  it('still draws the images stored in Folio', () => {
    const own = [`${window.location.origin}/files/team/plan.png`, '/files/team/plan.png', '/a/0a1b/plan.png'];
    const { container } = render(<AssistantMessageContent text={own.map((src) => `![plan](${src})`).join('\n\n')} />);
    expect(fetched(container)).toEqual(own);
  });

  it('shows the text of an image whose address cannot be used', () => {
    const { container } = render(<AssistantMessageContent text={'![one](data:image/png;base64,AAAA) ![two](http://[)'} />);
    expect(fetched(container)).toEqual([]);
    expect(container.textContent).toContain('one');
    expect(container.textContent).toContain('two');
  });
});
