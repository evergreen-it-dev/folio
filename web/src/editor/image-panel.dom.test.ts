// @vitest-environment jsdom
/** The host-independent image panel (image-panel.ts): reading an image's Markdown, saving, deleting, closing. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { imageSource, openImagePanel, openImageSourcePanel, parseImageSource } from './image-panel';

afterEach(() => {
  document.body.replaceChildren();
});

const panel = () => document.querySelector<HTMLElement>('.folio-image-editor');
const button = (cls: string) => panel()!.querySelector<HTMLButtonElement>(`.${cls}`)!;
const anchor = () => {
  const el = document.createElement('img');
  document.body.appendChild(el);
  return el;
};

describe('parseImageSource', () => {
  it('reads the Markdown form, undoing the alt escapes', () => {
    expect(parseImageSource('![a \\] b](/x/y.png)')).toEqual({ alt: 'a ] b', src: '/x/y.png' });
    expect(parseImageSource('![](<a b.png>)')).toEqual({ alt: '', src: '<a b.png>' });
  });
  it('reads the HTML form with its entities and width', () => {
    expect(parseImageSource('<img src="a.png?x=1&amp;y=2" alt="&quot;hi&quot;" width="50%">')).toEqual({ alt: '"hi"', src: 'a.png?x=1&y=2', width: '50%' });
    expect(parseImageSource('<img src="a.png" width="24">')).toEqual({ alt: '', src: 'a.png', width: '24' });
  });
  it('gives null for anything else, and imageSource round-trips what it reads', () => {
    expect(parseImageSource('[link](x)')).toBeNull();
    expect(parseImageSource('<img alt="x">')).toBeNull();
    for (const text of ['![a](b.png)', '<img src="a&amp;b.png" alt="q&quot;" width="75%">']) {
      const p = parseImageSource(text)!;
      expect(imageSource(p.alt, p.src, p.width)).toBe(text);
    }
  });
});

describe('writing an image', () => {
  it('wraps a path with spaces so the Markdown still reads, and keeps an already wrapped one', () => {
    expect(imageSource('a', 'my pic.png')).toBe('![a](<my pic.png>)');
    expect(imageSource('a', '<my pic.png>')).toBe('![a](<my pic.png>)');
    expect(imageSource('a', 'my pic.png', '50%')).toBe('<img src="my pic.png" alt="a" width="50%">');
    expect(imageSource('a', '<my pic.png>', '50%')).toBe('<img src="my pic.png" alt="a" width="50%">');
  });
  it('writes only sizes it knows, never a width that could break out of the attribute', () => {
    expect(imageSource('a', 'b.png', '240')).toContain('width="240"');
    expect(imageSource('a', 'b.png', '50%')).toContain('width="50%"');
    expect(imageSource('a', 'b.png', '50%"><script>')).toBe('![a](b.png)');
    expect(imageSource('a', 'b.png', '500%')).toBe('![a](b.png)');
  });
  it('keeps the title of a Markdown image through a save, in either form', () => {
    const onApply = vi.fn();
    openImageSourcePanel({ anchor: anchor(), source: '![a](b.png "Name")', onApply });
    panel()!.querySelector('input')!.value = 'c';
    button('folio-image-editor__save').click();
    expect(onApply).toHaveBeenLastCalledWith('![c](b.png "Name")');
    openImageSourcePanel({ anchor: anchor(), source: '![a](b.png "Name")', onApply });
    panel()!.querySelector('select')!.value = '25%';
    button('folio-image-editor__save').click();
    expect(onApply).toHaveBeenLastCalledWith('<img src="b.png" alt="a" title="Name" width="25%">');
  });
});

describe('the panel', () => {
  it('save hands over the description and size, then closes', () => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    openImagePanel({ anchor: anchor(), alt: 'old', src: 'a.png', onSave, onRemove: vi.fn(), onClose });
    const [alt, size] = [panel()!.querySelector('input')!, panel()!.querySelector('select')!];
    expect(alt.value).toBe('old');
    alt.value = 'new';
    size.value = '50%';
    button('folio-image-editor__save').click();
    expect(onSave).toHaveBeenCalledWith({ alt: 'new', width: '50%' });
    expect(onClose).toHaveBeenCalledWith('save');
    expect(panel()).toBeNull();
  });

  it('delete, cancel, Escape and an outside press each close it once with their reason', () => {
    const run = (act: () => void, reason: string, removed = false) => {
      const onRemove = vi.fn();
      const onClose = vi.fn();
      openImagePanel({ anchor: anchor(), alt: '', src: 'a.png', onSave: vi.fn(), onRemove, onClose });
      act();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledWith(reason);
      expect(onRemove).toHaveBeenCalledTimes(removed ? 1 : 0);
      expect(panel()).toBeNull();
    };
    run(() => button('folio-image-editor__delete').click(), 'remove', true);
    run(() => (Array.from(panel()!.querySelectorAll('button')).find((b) => b.className === '')! as HTMLButtonElement).click(), 'cancel');
    run(() => panel()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 'escape');
    run(() => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })), 'outside');
  });

  it('keeps a hand-written size, so saving the description does not reset it', () => {
    openImagePanel({ anchor: anchor(), alt: '', src: 'a.png', width: '240', onSave: vi.fn(), onRemove: vi.fn() });
    const select = panel()!.querySelector('select')!;
    expect(select.value).toBe('240');
    expect(select.selectedOptions[0].textContent).toBe('240 px');
  });

  it('opening another panel closes the first; the extra action closes first, then runs', () => {
    const first = vi.fn();
    openImagePanel({ anchor: anchor(), alt: '', src: 'a', onSave: vi.fn(), onRemove: vi.fn(), onClose: first });
    const order: string[] = [];
    openImagePanel({
      anchor: anchor(), alt: '', src: 'b', onSave: vi.fn(), onRemove: vi.fn(),
      onClose: () => order.push('closed'),
      extraAction: { label: 'Markdown', onClick: () => order.push('extra') },
    });
    expect(first).toHaveBeenCalledWith('cancel');
    expect(document.querySelectorAll('.folio-image-editor')).toHaveLength(1);
    button('folio-image-editor__extra').click();
    expect(order).toEqual(['closed', 'extra']);
  });

  it('the source panel hands back the new Markdown, or null for a delete; an unreadable source opens nothing', () => {
    const onApply = vi.fn();
    openImageSourcePanel({ anchor: anchor(), source: '![a](b.png)', onApply });
    panel()!.querySelector('select')!.value = '25%';
    button('folio-image-editor__save').click();
    expect(onApply).toHaveBeenLastCalledWith('<img src="b.png" alt="a" width="25%">');
    openImageSourcePanel({ anchor: anchor(), source: '![a](b.png)', onApply });
    button('folio-image-editor__delete').click();
    expect(onApply).toHaveBeenLastCalledWith(null);
    expect(openImageSourcePanel({ anchor: anchor(), source: 'nope', onApply })).toBeNull();
    expect(panel()).toBeNull();
  });
});
