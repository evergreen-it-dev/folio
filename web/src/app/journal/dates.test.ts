import { describe, expect, it } from 'vitest';
import { addDays, addMonths, localISODate, monthGrid, weekStartsOn } from './dates';

describe('journal dates', () => {
  it('writes the local date, not the UTC one', () => {
    expect(localISODate(new Date(2026, 11, 5, 23, 59))).toBe('2026-12-05');
    expect(localISODate(new Date(2026, 0, 1, 0, 0))).toBe('2026-01-01');
  });

  it('moves by days and months across month and year ends, clamping the day', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2024-01-31', 1)).toBe('2024-02-29');
    expect(addMonths('2026-01-15', -1)).toBe('2025-12-15');
  });

  it('builds whole weeks, padded with the neighbouring months', () => {
    const monday = monthGrid('2026-12-17', 1);
    expect(monday.every((w) => w.length === 7)).toBe(true);
    expect(monday[0][0].date).toBe('2026-11-30');
    expect(monday[monday.length - 1][6].date).toBe('2027-01-03');
    expect(monday.flat().filter((c) => c.inMonth)).toHaveLength(31);
    const sunday = monthGrid('2026-12-17', 0);
    expect(sunday[0][0].date).toBe('2026-11-29');
    // February 2026 starts on a Sunday: four Monday-first weeks plus a lead of six days.
    expect(monthGrid('2026-02-10', 1)).toHaveLength(5);
  });

  it('starts the week on Monday except for English, Japanese, Korean and Portuguese', () => {
    expect(weekStartsOn('uk')).toBe(1);
    expect(weekStartsOn('fr')).toBe(1);
    expect(weekStartsOn('en')).toBe(0);
    expect(weekStartsOn('pt-BR')).toBe(0);
  });
});
