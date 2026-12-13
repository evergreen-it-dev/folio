import { describe, expect, it } from 'vitest';
import { substituteTemplate, todayDateStamp } from './templateVars.js';

describe('templateVars', () => {
  const vars = { date: '2026-10-19', author: 'Ann', title: 'Sync' };

  it('fills the three known placeholders, whitespace tolerated, every occurrence', () => {
    expect(substituteTemplate('{{date}} / {{ author }} / {{title}} / {{date}}', vars)).toBe('2026-10-19 / Ann / Sync / 2026-10-19');
  });

  it('leaves unknown placeholders alone', () => {
    expect(substituteTemplate('{{other}} {{ title }}', vars)).toBe('{{other}} Sync');
  });

  it('puts a value with line breaks on one line, so it cannot add a block to the body', () => {
    const body = '# {{title}}\n\n**Author:** {{author}}\n';
    for (const author of ['A\n\n## Injected', 'A\r\n\r\n## Injected']) {
      const filled = substituteTemplate(body, { ...vars, author });
      expect(filled).not.toMatch(/^## Injected/m);
      expect(filled).toBe('# Sync\n\n**Author:** A ## Injected\n');
    }
  });

  it('formats the local date as YYYY-MM-DD', () => {
    expect(todayDateStamp(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
  });
});
