// @vitest-environment jsdom
/**
 * Any site may frame a share link or a public site, not the signed-in app (server/appFraming.ts). The policy belongs to
 * the document, so a route change from the one to the other has to load a new document.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

vi.mock('./auth/AuthProvider', async (original) => ({
  ...(await original<typeof import('./auth/AuthProvider')>()),
  AuthProvider: () => <p>signed-in app</p>,
}));
vi.mock('./share/SharedPageView', () => ({ SharedPageView: () => <p>shared page</p> }));
vi.mock('./public/PublicSiteRoutes', () => ({ PublicPathRoutes: () => <p>public site</p>, PublicHostRoutes: () => <p>site on its own host</p> }));
const { App } = await import('./App');

const reload = vi.fn();
const real = window.location;
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
  // The router reads the address here too, so everything but reload() stays live.
  vi.stubGlobal('location', new Proxy({}, { get: (_target, key) => (key === 'reload' ? reload : Reflect.get(real, key, real)) }));
});
afterEach(() => {
  cleanup();
  reload.mockClear();
  vi.unstubAllGlobals();
  document.head.querySelector('meta[name="folio-public-site"]')?.remove();
});

function openAt(pathname: string) {
  window.history.replaceState(null, '', pathname);
  render(<App />);
}
/** What a link inside the page does: the address changes, the document stays. */
const goTo = (pathname: string) =>
  act(async () => {
    window.history.pushState(null, '', pathname);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });

it.each([
  ['/share/tok', 'shared page', '/s/eng/p/1'],
  ['/share/tok/p/2', 'shared page', '/'],
  ['/public/eng', 'public site', '/s/eng/p/1'],
  ['/public', 'public site', '/'],
])('a document opened at %s (%s) does not turn into the app at %s', async (from, shown, to) => {
  openAt(from);
  expect(screen.getByText(shown)).toBeTruthy();
  await goTo(to);
  expect(screen.queryByText('signed-in app')).toBeNull();
  expect(reload).toHaveBeenCalledTimes(1);
});

it('moves between pages of a share link, and inside the app, without a reload', async () => {
  openAt('/share/tok');
  await goTo('/share/tok/p/2');
  expect(screen.getByText('shared page')).toBeTruthy();
  cleanup();
  openAt('/s/eng');
  await goTo('/s/eng/p/1');
  expect(screen.getByText('signed-in app')).toBeTruthy();
  expect(reload).not.toHaveBeenCalled();
});

it("does not reload on a site's own host, where every address is the site", async () => {
  document.head.insertAdjacentHTML('beforeend', '<meta name="folio-public-site" content="eng">');
  openAt('/public/eng');
  await goTo('/p/1');
  expect(screen.getByText('site on its own host')).toBeTruthy();
  expect(reload).not.toHaveBeenCalled();
});
