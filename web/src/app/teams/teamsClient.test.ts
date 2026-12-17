import { describe, expect, it } from 'vitest';
import { themeFromTeams } from './teamsClient';

describe('Teams theme', () => {
  it('maps the Teams themes onto light and dark', () => {
    expect(themeFromTeams('default')).toBe('light');
    expect(themeFromTeams(undefined)).toBe('light');
    expect(themeFromTeams('dark')).toBe('dark');
    expect(themeFromTeams('contrast')).toBe('dark');
  });
});
