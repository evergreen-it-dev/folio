// @vitest-environment jsdom
/** The OpenAI-compatible card: load models fills a checkbox list, save sends the base URL and the chosen models. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { ToastProvider } from '../ui/Toast';
import '../i18n/register';
import { OpenAiCompatibleCard } from './OpenAiCompatibleCard';

beforeAll(async () => {
  await i18next.changeLanguage('en');
});
afterEach(cleanup);

function renderCard(props: Partial<Parameters<typeof OpenAiCompatibleCard>[0]> = {}) {
  const onLoadModels = vi.fn(async () => ({ models: ['llama3.2', 'qwen2.5:7b'] }));
  const onSave = vi.fn(async () => ({}));
  const onChanged = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
      <ToastProvider>
        <OpenAiCompatibleCard level="instance" saved={null} encryptionAvailable onLoadModels={onLoadModels} onSave={onSave} onChanged={onChanged} {...props} />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return { onLoadModels, onSave, onChanged };
}

describe('OpenAiCompatibleCard', () => {
  it('loads models into a list, lets the user tick some and saves base URL plus models', async () => {
    const { onLoadModels, onSave, onChanged } = renderCard();
    expect(screen.getByText(/sent to this server/)).toBeTruthy();
    expect(screen.getByText(/localhost:11434/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'http://localhost:11434/v1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));
    await waitFor(() => expect(onLoadModels).toHaveBeenCalledWith({ baseUrl: 'http://localhost:11434/v1' }));
    const first = await screen.findByRole('checkbox', { name: 'llama3.2' });
    await screen.findByRole('checkbox', { name: 'qwen2.5:7b' });
    fireEvent.click(first);
    expect((screen.getByLabelText('Models') as HTMLTextAreaElement).value).toBe('llama3.2');
    fireEvent.click(screen.getByRole('button', { name: 'Check & connect' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ baseUrl: 'http://localhost:11434/v1', models: ['llama3.2'] }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  it('shows the saved connection and keeps Save off until there is a model', () => {
    renderCard({ level: 'space', saved: { configured: true, baseUrl: 'https://openrouter.ai/api/v1', models: ['a/b:free'] } });
    expect(screen.getByText(/Address: https:\/\/openrouter\.ai\/api\/v1/)).toBeTruthy();
    expect(screen.getByText(/Public https address only/)).toBeTruthy();
    expect((screen.getByLabelText('Models') as HTMLTextAreaElement).value).toBe('a/b:free');
    fireEvent.change(screen.getByLabelText('Models'), { target: { value: '' } });
    expect((screen.getByRole('button', { name: 'Check & connect' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
