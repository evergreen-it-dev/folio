// @vitest-environment jsdom
/** The card of a link to a page that is not there still carries the extra buttons (Edit, Remove). */
import { describe, expect, it } from 'vitest';
import { createPreviewCard } from '../markdown/pagePreview';

describe('createPreviewCard', () => {
  it('keeps the extra buttons when the page is missing', async () => {
    const { dom } = createPreviewCard({
      load: async () => null,
      body: () => null,
      space: 'eng',
      onOpen: () => undefined,
      extraButtons: () => {
        const b = document.createElement('button');
        b.textContent = 'Edit link';
        return [b];
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(dom.classList.contains('cm-folio-preview--missing')).toBe(true);
    expect(dom.textContent).toContain('Edit link');
  });

  it('is the plain message without extra buttons', async () => {
    const { dom } = createPreviewCard({ load: async () => null, body: () => null, space: 'eng', onOpen: () => undefined });
    await new Promise((r) => setTimeout(r, 0));
    expect(dom.querySelector('button')).toBeNull();
  });
});
