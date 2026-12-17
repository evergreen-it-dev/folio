// @vitest-environment jsdom
/**
 * Below the md breakpoint the sidebar is an off-canvas drawer. The header row
 * is the space name and its menus, so the dismiss control sits just to the
 * right of the drawer. jsdom applies no layout, so this pins the control and
 * Escape, not the pixel position (that is CSS: absolute, left-full, md:hidden).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import i18next from 'i18next';
import { ToastProvider } from '../ui/Toast';
import '../i18n/register';
import { Sidebar } from './Sidebar';

vi.mock('../auth/AuthProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth/AuthProvider')>();
  return {
    ...actual,
    useAuth: () => ({
      user: { id: 'u1', name: 'Ada', email: 'ada@example.com', isAdmin: true },
      memberships: {},
      logout: () => {},
      loggingOut: false,
    }),
    useSpaceRole: () => undefined,
  };
});

vi.mock('../assistant/runState', () => ({
  useAssistantRun: () => ({ isRunning: false }),
}));

vi.mock('../assistant/AssistantHost', () => ({
  useAssistantUi: () => ({ open: false, toggle: () => {} }),
}));

beforeAll(async () => {
  await i18next.changeLanguage('en');
});

afterEach(() => {
  cleanup();
});

function renderSidebar(mobileOpen: boolean, onMobileClose = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ToastProvider>
          <button type="button" data-sidebar-toggle="">
            Menu
          </button>
          <Sidebar space="docs" desktopCollapsed={false} mobileOpen={mobileOpen} onMobileClose={onMobileClose} />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return onMobileClose;
}

describe('Sidebar mobile drawer close', () => {
  beforeAll(() => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('767'),
      media: query,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return false;
      },
      onchange: null,
      addListener() {},
      removeListener() {},
    })) as unknown as typeof window.matchMedia;
  });

  it('offers a close button while the drawer is open and none while it is shut', () => {
    const onMobileClose = renderSidebar(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onMobileClose).toHaveBeenCalledTimes(1);

    cleanup();
    renderSidebar(false);
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  });

  it('moves focus to the close button, and Escape sends it back to the sidebar toggle', () => {
    const toggle = () => document.querySelector<HTMLButtonElement>('[data-sidebar-toggle]')!;
    renderSidebar(true);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.activeElement).toBe(toggle());
  });

  it('does not pull focus back to Close when the parent re-renders with a new handler', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = (onMobileClose: () => void) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ToastProvider>
            <button type="button" data-sidebar-toggle="">
              Menu
            </button>
            <Sidebar space="docs" desktopCollapsed={false} mobileOpen onMobileClose={onMobileClose} />
          </ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
    const { rerender } = render(tree(vi.fn()));
    const toggle = document.querySelector<HTMLButtonElement>('[data-sidebar-toggle]')!;
    toggle.focus();

    const latest = vi.fn();
    rerender(tree(latest));
    expect(document.activeElement).toBe(toggle);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(latest).toHaveBeenCalledTimes(1);
  });

  it('leaves Escape to a dialog that is already open', () => {
    const onMobileClose = renderSidebar(true);
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onMobileClose).not.toHaveBeenCalled();

    dialog.hidden = true;
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onMobileClose).toHaveBeenCalledTimes(1);
    dialog.remove();
  });
});
