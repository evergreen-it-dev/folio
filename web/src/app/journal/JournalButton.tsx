import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { CalendarDays, ChevronDown, MoreHorizontal, Settings, PowerOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import { useApiErrorText } from '../errorText';
import { useOutsideClick } from '../hooks';
import { useToast } from '../ui/Toast';
import { Menu, MenuItem } from '../ui/Menu';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { RowIconBox, kindIconProps } from '../sidebar/PageGlyph';
import { JournalCalendar } from './JournalCalendar';
import { localISODate } from './dates';
import '../i18n/register';

const VIEWPORT_MARGIN = 8;

export interface JournalButtonProps {
  space: string;
  canCreate: boolean;
  /** No connection: opening a day needs the server. */
  offline?: boolean;
  /** Space admin: the menu also has the settings and «Turn off journal». */
  canAdmin?: boolean;
  /** The journal's folder, named in the turn-off confirmation. */
  folder?: string;
  /** Opens the «Journal…» settings dialog. */
  onOpenSettings?: () => void;
  /** Closes the mobile drawer once a page is opened. */
  onNavigate?: () => void;
}

/**
 * The journal's entry in the sidebar (shown only while the space has the journal on): «Today» opens the
 * local date's page — creating it for an editor — and the small chevron beside it opens a month calendar.
 */
export function JournalButton({ space, canCreate, offline = false, canAdmin = false, folder, onOpenSettings, onNavigate }: JournalButtonProps) {
  const { t } = useTranslation('app');
  const errorText = useApiErrorText();
  const showToast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [confirmingOff, setConfirmingOff] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const openDay = useMutation({
    // Same as the other creators of the sidebar: not paused by React Query's own offline handling, the button is disabled offline instead.
    networkMode: 'always',
    mutationFn: (date: string) => api.openJournalDay(space, date),
    onSuccess: (day) => {
      void queryClient.invalidateQueries({ queryKey: ['journal', space] });
      if (day.created) void queryClient.invalidateQueries({ queryKey: ['tree', space] });
      setOpen(false);
      onNavigate?.();
      navigate(`/s/${space}/p/${day.id}`);
    },
    onError: (err) => showToast(errorText(err, 'journal.openFailed')),
  });

  /** Anyone below editor can only open a day that already has a page: found with the list, never created. */
  async function openExisting(date: string) {
    try {
      const { days } = await api.listJournalDays(space, date, date);
      if (days.length === 0) {
        showToast(t('journal.noEntryToday'), 'info');
        return;
      }
      setOpen(false);
      onNavigate?.();
      navigate(`/s/${space}/p/${days[0].id}`);
    } catch (err) {
      showToast(errorText(err, 'journal.openFailed'));
    }
  }

  // Turning off only clears the folder: the day pages stay as ordinary pages. The row goes once the spaces list is refetched.
  const turnOff = useMutation({
    networkMode: 'always',
    mutationFn: () => api.updateJournalSettings(space, { folder: null }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['spaces'] });
      void queryClient.invalidateQueries({ queryKey: ['journal', space] });
      setConfirmingOff(false);
    },
    onError: (err) => {
      setConfirmingOff(false);
      showToast(errorText(err, 'journal.menu.turnOffFailed'));
    },
  });

  function today() {
    const date = localISODate();
    if (canCreate) openDay.mutate(date);
    else void openExisting(date);
  }

  useOutsideClick([rowRef, panelRef], () => setOpen(false));

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    const row = rowRef.current;
    const panel = panelRef.current;
    if (!row || !panel) return;
    const rect = row.getBoundingClientRect();
    const box = panel.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = document.documentElement.clientHeight;
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, viewportWidth - box.width - VIEWPORT_MARGIN));
    const top = Math.max(VIEWPORT_MARGIN, Math.min(rect.bottom + 4, viewportHeight - box.height - VIEWPORT_MARGIN));
    setCoords({ top, left });
  }, [open]);

  function onPanelKeyDown(event: React.KeyboardEvent) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      setOpen(false);
      toggleRef.current?.focus();
    }
  }

  const rowButton =
    'flex items-center rounded-md text-left text-[13px] leading-5 text-neutral-800 hover:bg-neutral-200/60 disabled:opacity-50 dark:text-neutral-200 dark:hover:bg-white/[0.06]';

  return (
    <div
      ref={rowRef}
      className="group mx-2 mt-px flex items-stretch gap-px"
      data-testid="journal-row"
      onContextMenu={(e) => {
        // Right click = the «⋯» button (same as a tree row); the panel lands next to the row.
        // Portaled children (the calendar, the dialog) bubble their events through React; only the row itself counts.
        if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
        const button = e.currentTarget.querySelector<HTMLButtonElement>('.journal-row__more button');
        if (!button) return;
        e.preventDefault();
        button.click();
      }}
    >
      <button
        type="button"
        onClick={today}
        disabled={offline || openDay.isPending}
        title={offline ? t('journal.offlineHint') : t('journal.todayHint')}
        // py-2 md:py-[3px]: the touch-target floor on <md, the dense 26px row at md+ (like the rows around it).
        className={`${rowButton} min-w-0 flex-1 gap-2 py-2 pl-1 pr-2 md:py-[3px]`}
      >
        <RowIconBox>
          <CalendarDays {...kindIconProps} />
        </RowIconBox>
        <span className="min-w-0 flex-1 truncate">{t('journal.today')}</span>
      </button>
      {/* The same «⋯» as a tree row: shown on hover and focus, always on touch screens. A right click on the row presses it. */}
      <span className="journal-row__more shrink-0 opacity-0 focus-within:opacity-100 group-hover:opacity-100 max-md:opacity-100">
        <Menu triggerLabel={t('journal.menu.more')} align="right" trigger={<MoreHorizontal size={13} />}>
          {(close) => (
            <>
              <MenuItem
                icon={<CalendarDays size={14} />}
                disabled={offline || openDay.isPending}
                onSelect={() => {
                  close();
                  today();
                }}
              >
                {t('journal.menu.openToday')}
              </MenuItem>
              <MenuItem
                icon={<CalendarDays size={14} />}
                onSelect={() => {
                  close();
                  setOpen(true);
                }}
              >
                {t('journal.menu.calendar')}
              </MenuItem>
              {canAdmin && onOpenSettings && (
                <MenuItem
                  icon={<Settings size={14} />}
                  onSelect={() => {
                    close();
                    onOpenSettings();
                  }}
                >
                  {t('journal.menu.settings')}
                </MenuItem>
              )}
              {canAdmin && (
                <MenuItem
                  icon={<PowerOff size={14} />}
                  destructive
                  disabled={offline}
                  title={offline ? t('journal.offlineHint') : undefined}
                  onSelect={() => {
                    close();
                    setConfirmingOff(true);
                  }}
                >
                  {t('journal.menu.turnOff')}
                </MenuItem>
              )}
            </>
          )}
        </Menu>
      </span>
      <button
        ref={toggleRef}
        type="button"
        aria-label={open ? t('journal.calendarClose') : t('journal.calendarOpen')}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t('journal.calendar')}
        onClick={() => setOpen((v) => !v)}
        className={`${rowButton} w-8 shrink-0 justify-center`}
      >
        <ChevronDown size={14} aria-hidden="true" className={open ? 'rotate-180' : ''} />
      </button>
      {open &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label={t('journal.calendar')}
            onKeyDown={onPanelKeyDown}
            style={{ top: coords?.top ?? 0, left: coords?.left ?? 0, visibility: coords ? 'visible' : 'hidden' }}
            className="fixed z-50 rounded-lg border border-neutral-200 bg-white p-3 shadow-lg dark:border-neutral-700 dark:bg-neutral-900"
          >
            <JournalCalendar
              space={space}
              canCreate={canCreate && !offline}
              onPick={(date, existing) => {
                if (existing) {
                  setOpen(false);
                  onNavigate?.();
                  navigate(`/s/${space}/p/${existing.id}`);
                } else openDay.mutate(date);
              }}
            />
          </div>,
          document.body,
        )}
      {confirmingOff && (
        <ConfirmDialog
          title={t('journal.menu.turnOffTitle')}
          destructive
          confirmLabel={t('journal.menu.turnOff')}
          busy={turnOff.isPending}
          onCancel={() => setConfirmingOff(false)}
          onConfirm={() => turnOff.mutate()}
        >
          {t('journal.menu.turnOffBody', { folder: folder ?? '' })}
        </ConfirmDialog>
      )}
    </div>
  );
}
