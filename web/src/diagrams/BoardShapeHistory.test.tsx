// @vitest-environment jsdom
import { act } from '@testing-library/react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import i18next from 'i18next';
import * as Y from 'yjs';
import { BoardShapeHistory } from './BoardShapeHistory';
import './i18n/register';

it('a guest who took the name of a member is shown as a guest', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await i18next.changeLanguage('en');
  const elements = new Y.Doc().getMap<unknown>('elements');
  const note = { id: 'note', type: 'rectangle', customData: { folioCreatedBy: 'guest:Ann Lee', folioUpdatedBy: 'u-ann' } };
  elements.set('note', note);
  const container = document.createElement('div');
  container.innerHTML = '<div class="context-menu"></div>';
  const host = container.appendChild(document.createElement('div'));
  document.body.appendChild(container);
  const api = { getAppState: () => ({ selectedElementIds: { note: true } }), getSceneElements: () => [note] };
  const root = createRoot(host);
  act(() =>
    root.render(<BoardShapeHistory api={api as never} containerRef={{ current: container }} elements={elements} reactions={null} userId="u-me" names={{ 'u-ann': 'Ann Lee' }} />),
  );
  await act(async () => {
    container.dispatchEvent(new Event('contextmenu'));
    await new Promise((r) => setTimeout(r, 60));
  });
  const card = container.querySelector('[data-board-shape-history]')?.textContent;
  expect(card).toContain('Added by: Ann Lee (guest)');
  expect(card).toMatch(/Last edited by: Ann Lee$/);
  act(() => root.unmount());
  container.remove();
});
