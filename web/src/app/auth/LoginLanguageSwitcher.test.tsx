// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { LoginScreen } from './LoginScreen';
import { SetupScreen } from './SetupScreen';
import { LANG_STORAGE_KEY } from '../../i18n';
import { UI_LANGUAGES, languageName } from '../../i18n/languages';
import english from '../i18n/en.json';

const bundles = import.meta.glob<typeof english>('../i18n/*.json', { eager: true, import: 'default' });

beforeEach(async () => {
  localStorage.clear();
  await i18next.changeLanguage('en');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function withClient(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

describe('language switcher on signed-out screens', () => {
  it('switches the login page language, remembers it, and sends no profile PATCH', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    withClient(<LoginScreen onDone={() => {}} google={false} />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(english.auth.login.title);

    for (const language of UI_LANGUAGES) {
      fireEvent.click(screen.getByRole('button', { name: languageName(language) }));
      await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent)
        .toBe(bundles[`../i18n/${language}.json`].auth.login.title));
      expect(localStorage.getItem(LANG_STORAGE_KEY)).toBe(language);
      expect(screen.getByRole('button', { name: languageName(language) }).getAttribute('aria-pressed')).toBe('true');
    }

    fireEvent.click(screen.getByRole('button', { name: languageName('en') }));
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(english.auth.login.title));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is also on the first-run setup screen', () => {
    withClient(<SetupScreen onDone={() => {}} />);
    for (const language of UI_LANGUAGES) {
      expect(screen.getByRole('button', { name: languageName(language) })).toBeTruthy();
    }
  });
});
