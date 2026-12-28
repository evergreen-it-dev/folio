// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import i18next from 'i18next';
import { ReadingWithToc } from './ReadingToc';

beforeAll(async () => {
  await i18next.changeLanguage('en');
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} unobserve() {} });
});
afterEach(cleanup);

const DOC = '# Guide\n\n## Setup\n\ntext\n\n### Install\n\ntext\n\n## Usage\n';

describe('ReadingWithToc', () => {
  it('lists headings by real level and skips the title heading', () => {
    render(<ReadingWithToc markdown={DOC} title="Guide"><p>body</p></ReadingWithToc>);
    const aside = screen.getByTestId('reading-toc');
    const buttons = Array.from(aside.querySelectorAll('ul button'));
    expect(buttons.map((b) => b.textContent)).toEqual(['Setup', 'Install', 'Usage']);
    expect(buttons[0].className).toContain('pl-4');
    expect(buttons[1].className).toContain('pl-7');
    expect(screen.getByText('body')).toBeTruthy();
  });

  it('scrolls to the heading on click', () => {
    const scroll = vi.fn();
    const h = document.createElement('h2');
    h.id = 'user-content-usage';
    h.scrollIntoView = scroll;
    document.body.appendChild(h);
    render(<ReadingWithToc markdown={DOC} title="Guide"><p>body</p></ReadingWithToc>);
    fireEvent.click(screen.getByTestId('reading-toc').querySelectorAll('ul button')[2]);
    expect(scroll).toHaveBeenCalled();
    h.remove();
  });

  it('renders no outline with fewer than two headings', () => {
    render(<ReadingWithToc markdown={'# Guide\n\n## Only\n'} title="Guide"><p>body</p></ReadingWithToc>);
    expect(screen.queryByTestId('reading-toc')).toBeNull();
    expect(screen.getByText('body')).toBeTruthy();
  });
});

describe('ReadingWithToc notes and TODOs', () => {
  const MD = '# Guide\n\n> [!WARNING]\n> Careful here\n\n- [ ] ship it\n- [x] shipped\n\nTODO call @ann\n';
  it('lists callouts, open checklist items and TODOs even without headings', () => {
    render(<ReadingWithToc markdown={MD} title="Guide"><p>body</p></ReadingWithToc>);
    const aside = screen.getByTestId('reading-toc');
    const rows = Array.from(aside.querySelectorAll('button[title]')).map((b) => b.getAttribute('title'));
    expect(rows).toContain('Careful here');
    expect(rows).toContain('ship it');
    expect(rows).not.toContain('shipped');
    expect(aside.textContent).toContain('call');
    expect(aside.textContent).toContain('@ann');
  });

  it('draws the first 1,000 TODOs and counts them all', () => {
    render(<ReadingWithToc markdown={'TODO call\n'.repeat(1_100)}><p>body</p></ReadingWithToc>);
    const aside = screen.getByTestId('reading-toc');
    expect(aside.querySelectorAll('button[title="TODO call"]')).toHaveLength(1_000);
    expect(aside.textContent).toContain('1100');
  });
});
