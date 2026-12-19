// @vitest-environment jsdom
/**
 * The one-time hint for the moved personal settings: shows once, draws its tag
 * only when the user menu anchor is in the DOM, and «Got it» / Esc / opening
 * the menu mark it seen.
 * jsdom has no layout, so anchors get a stubbed rect.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { WhatsNewTour, openWhatsNewTour } from './WhatsNewTour';
import { WHATS_NEW_STORAGE_KEY, dismissWhatsNew } from './whatsNewSteps';
import '../i18n/register';

beforeAll(async () => {
  await i18next.changeLanguage('en');
});

function addAnchor(name: string) {
  const el = document.createElement('div');
  el.setAttribute('data-tour', name);
  el.getBoundingClientRect = () => ({ x: 20, y: 20, top: 20, left: 20, right: 120, bottom: 60, width: 100, height: 40, toJSON: () => ({}) }) as DOMRect;
  document.body.appendChild(el);
  return el;
}

function mount(client = new QueryClient(), delayMs = 0) {
  return render(
    <QueryClientProvider client={client}>
      <WhatsNewTour delayMs={delayMs} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

const seen = () => window.localStorage.getItem(WHATS_NEW_STORAGE_KEY);

describe('WhatsNewTour', () => {
  it('shows once, tags the user menu, and «Got it» marks it seen', async () => {
    addAnchor('user-menu');
    const first = mount();
    expect(await screen.findByRole('dialog', { name: 'Your settings moved' })).toBeTruthy();
    expect(screen.getByText('Personal settings are now in the Account section of the menu under your name.')).toBeTruthy();
    expect(screen.getByText('personal settings — in Account')).toBeTruthy();
    expect(seen()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(seen()).toBe('1');
    first.unmount();
    mount();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Esc closes it and marks it seen', async () => {
    addAnchor('user-menu');
    mount();
    await screen.findByRole('dialog');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(seen()).toBe('1');
  });

  it('opening the user menu itself closes it and marks it seen', async () => {
    addAnchor('user-menu');
    mount();
    await screen.findByRole('dialog');
    act(() => dismissWhatsNew());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(seen()).toBe('1');
  });

  it('with no anchor on screen the card still says what moved, without a tag', async () => {
    mount();
    expect(await screen.findByText('Personal settings are now in the Account section of the menu under your name.')).toBeTruthy();
    expect(screen.queryByText('personal settings — in Account')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }));
    expect(seen()).toBe('1');
  });

  it('stays hidden in demo mode, and can be reopened on purpose', async () => {
    addAnchor('user-menu');
    window.localStorage.setItem(WHATS_NEW_STORAGE_KEY, '1');
    const client = new QueryClient();
    client.setQueryData(['auth', 'state'], { demo: { resetHours: 1 } });
    mount(client);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('dialog')).toBeNull();
    openWhatsNewTour();
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('does not steal focus from an input the user is typing in when it appears', async () => {
    addAnchor('user-menu');
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    mount();
    expect(await screen.findByRole('dialog', { name: 'Your settings moved' })).toBeTruthy();
    expect(document.activeElement).toBe(input);
  });

  it('opening the user menu before the delay is over cancels the hint for good', async () => {
    addAnchor('user-menu');
    mount(new QueryClient(), 60);
    act(() => dismissWhatsNew());
    await new Promise((r) => setTimeout(r, 120));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(seen()).toBe('1');
  });
});
