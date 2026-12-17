import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { JournalDay } from '@shared/journal';
import { api } from '../api';
import { addDays, addMonths, localISODate, monthGrid, parseISODate, weekStartsOn, weekday } from './dates';
import '../i18n/register';

export interface JournalCalendarProps {
  space: string;
  /** An editor opens (and so creates) any day; anyone else only the days that have a page. */
  canCreate: boolean;
  /** A day was chosen: `existing` is its page when it has one. */
  onPick: (date: string, existing: JournalDay | undefined) => void;
  /** The month shown first; default: this month. */
  initialDate?: string;
}

/**
 * A month calendar of the journal: the days that have a page are marked, today is ringed, a click opens the day.
 * Keyboard: the grid is one tab stop; arrows move by a day / a week, Home and End to the ends of the week, Page Up
 * and Page Down by a month; Enter or Space opens the focused day.
 */
export function JournalCalendar({ space, canCreate, onPick, initialDate }: JournalCalendarProps) {
  const { t, i18n } = useTranslation('app');
  const today = localISODate();
  const [focused, setFocused] = useState(initialDate ?? today);
  const gridRef = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(false);
  const startsOn = weekStartsOn(i18n.language);
  const weeks = useMemo(() => monthGrid(focused, startsOn), [focused, startsOn]);
  const from = weeks[0][0].date;
  const to = weeks[weeks.length - 1][6].date;

  const days = useQuery({ queryKey: ['journal', space, from, to], queryFn: () => api.listJournalDays(space, from, to), staleTime: 15_000 });
  const byDate = useMemo(() => new Map((days.data?.days ?? []).map((d) => [d.date, d])), [days.data]);

  const monthLabel = useMemo(() => {
    const { year, month } = parseISODate(focused);
    return new Intl.DateTimeFormat(i18n.language, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(year, month - 1, 1)));
  }, [focused, i18n.language]);
  const weekdayNames = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(i18n.language, { weekday: 'short', timeZone: 'UTC' });
    const long = new Intl.DateTimeFormat(i18n.language, { weekday: 'long', timeZone: 'UTC' });
    return weeks[0].map((c) => ({ short: fmt.format(new Date(`${c.date}T00:00:00Z`)), long: long.format(new Date(`${c.date}T00:00:00Z`)) }));
  }, [weeks, i18n.language]);
  const dayLabel = (date: string) => {
    const { year, month, day } = parseISODate(date);
    return new Intl.DateTimeFormat(i18n.language, { dateStyle: 'full', timeZone: 'UTC' }).format(new Date(Date.UTC(year, month - 1, day)));
  };

  // After a keyboard move the new day's button takes the focus once it is rendered (it may be in another month).
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    gridRef.current?.querySelector<HTMLButtonElement>(`button[data-date="${focused}"]`)?.focus();
  }, [focused, weeks]);

  function go(next: string) {
    moveFocus.current = true;
    setFocused(next);
  }

  function onKeyDown(event: React.KeyboardEvent) {
    const step: Record<string, string | undefined> = {
      ArrowLeft: addDays(focused, -1),
      ArrowRight: addDays(focused, 1),
      ArrowUp: addDays(focused, -7),
      ArrowDown: addDays(focused, 7),
      PageUp: addMonths(focused, -1),
      PageDown: addMonths(focused, 1),
      Home: addDays(focused, -((weekday(focused) - startsOn + 7) % 7)),
      End: addDays(focused, 6 - ((weekday(focused) - startsOn + 7) % 7)),
    };
    const next = step[event.key];
    if (!next) return;
    event.preventDefault();
    go(next);
  }

  const navButton = 'flex h-7 w-7 items-center justify-center rounded-md text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-white/10';

  return (
    <div className="w-[17.5rem] select-none">
      <div className="mb-2 flex items-center gap-1">
        <button type="button" className={navButton} aria-label={t('journal.prev')} onClick={() => setFocused(addMonths(focused, -1))}>
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <div className="min-w-0 flex-1 truncate text-center text-sm font-medium capitalize" aria-live="polite">
          {monthLabel}
        </div>
        <button type="button" className={navButton} aria-label={t('journal.next')} onClick={() => setFocused(addMonths(focused, 1))}>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
      <div ref={gridRef} role="grid" aria-label={monthLabel} onKeyDown={onKeyDown} className="flex flex-col gap-0.5">
        <div role="row" className="grid grid-cols-7 text-center text-[11px] text-neutral-500 dark:text-neutral-400">
          {weekdayNames.map((n) => (
            <div key={n.long} role="columnheader" aria-label={n.long} className="py-1">
              {n.short}
            </div>
          ))}
        </div>
        {weeks.map((week) => (
          <div key={week[0].date} role="row" className="grid grid-cols-7 gap-0.5">
            {week.map((cell) => {
              const entry = byDate.get(cell.date);
              const isToday = cell.date === today;
              const disabled = !entry && !canCreate;
              const isFocus = cell.date === focused;
              return (
                <div key={cell.date} role="gridcell" aria-selected={isToday || undefined} className="flex justify-center">
                  <button
                    type="button"
                    data-date={cell.date}
                    data-has-entry={entry ? 'true' : 'false'}
                    tabIndex={isFocus ? 0 : -1}
                    aria-disabled={disabled || undefined}
                    aria-current={isToday ? 'date' : undefined}
                    aria-label={`${dayLabel(cell.date)}${entry ? `, ${t('journal.hasEntry')}` : disabled ? `, ${t('journal.noEntry')}` : ''}`}
                    title={disabled ? t('journal.noEntry') : undefined}
                    onClick={() => {
                      if (disabled) return;
                      onPick(cell.date, entry);
                    }}
                    onFocus={() => setFocused(cell.date)}
                    className={[
                      'relative flex h-8 w-8 items-center justify-center rounded-full text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-sky-500',
                      cell.inMonth ? 'text-neutral-900 dark:text-neutral-100' : 'text-neutral-400 dark:text-neutral-600',
                      disabled ? 'cursor-default opacity-50' : 'hover:bg-neutral-100 dark:hover:bg-white/10',
                      isToday ? 'font-semibold ring-1 ring-neutral-900 dark:ring-white' : '',
                    ].join(' ')}
                  >
                    {parseISODate(cell.date).day}
                    {entry && <span aria-hidden="true" className="absolute bottom-0.5 h-1 w-1 rounded-full bg-sky-500 dark:bg-sky-400" />}
                  </button>
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div className="mt-2 flex items-center justify-between text-xs">
        <button type="button" className="rounded-md px-2 py-1 text-neutral-600 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-white/10" onClick={() => go(today)}>
          {t('journal.goToday')}
        </button>
        {days.isError && <span role="alert" className="text-red-600 dark:text-red-400">{t('journal.loadFailed')}</span>}
      </div>
    </div>
  );
}
