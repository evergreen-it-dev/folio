/** Date helpers of the journal calendar. All dates are plain local calendar dates written YYYY-MM-DD; no time zones are involved beyond "today". */

export function isoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** The user's local date, YYYY-MM-DD (not UTC: toISOString would shift the day near midnight). */
export function localISODate(now: Date = new Date()): string {
  return isoDate(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

export function parseISODate(date: string): { year: number; month: number; day: number } {
  const [year, month, day] = date.split('-').map(Number);
  return { year, month, day };
}

/** `date` moved by `days` (negative: back), on the calendar. */
export function addDays(date: string, days: number): string {
  const { year, month, day } = parseISODate(date);
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return isoDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/** `date` moved by `months`, its day clamped to the length of the target month (31 Jan + 1 month = 28/29 Feb). */
export function addMonths(date: string, months: number): string {
  const { year, month, day } = parseISODate(date);
  const first = new Date(Date.UTC(year, month - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return isoDate(first.getUTCFullYear(), first.getUTCMonth() + 1, Math.min(day, last));
}

/** 0 = Sunday .. 6 = Saturday. */
export function weekday(date: string): number {
  const { year, month, day } = parseISODate(date);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** The first day of the week in the language of the interface: Monday for most of Europe, Sunday for English, Japanese, Korean and Brazilian Portuguese. */
export function weekStartsOn(lang: string): 0 | 1 {
  const base = lang.toLowerCase().split('-')[0];
  return base === 'en' || base === 'ja' || base === 'ko' || base === 'pt' ? 0 : 1;
}

export interface CalendarCell {
  date: string;
  /** Belongs to the shown month (the grid also shows the ends of the neighbouring ones). */
  inMonth: boolean;
}

/** The weeks of the month containing `anchor` (any day of it), each 7 cells, the first and last week padded with the neighbouring months' days. */
export function monthGrid(anchor: string, startsOn: 0 | 1): CalendarCell[][] {
  const { year, month } = parseISODate(anchor);
  const first = isoDate(year, month, 1);
  const lead = (weekday(first) - startsOn + 7) % 7;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const weeks = Math.ceil((lead + daysInMonth) / 7);
  const start = addDays(first, -lead);
  return Array.from({ length: weeks }, (_, w) =>
    Array.from({ length: 7 }, (_, d) => {
      const date = addDays(start, w * 7 + d);
      return { date, inMonth: date.slice(0, 7) === first.slice(0, 7) };
    }),
  );
}
