import { z } from 'zod';

/**
 * Journal / daily notes of a space (migration 072, public issue #67).
 *
 * Off by default. When on, the day page of a date is `<folder>/YYYY-MM-DD.md` (H1 = the date), found or created by
 * POST /api/spaces/:space/journal/:date and by the MCP tool `journal_day`. The date is the caller's LOCAL date: the
 * client sends it, the server only checks that it is a real calendar date.
 */
export const DEFAULT_JOURNAL_FOLDER = 'journal';
export const MAX_JOURNAL_FOLDER_LENGTH = 200;
/** The longest span GET /api/spaces/:space/journal answers (the calendar asks for one month). */
export const MAX_JOURNAL_RANGE_DAYS = 400;

/** A real calendar date written YYYY-MM-DD (2026-02-30 is not one). */
export function isJournalDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export const journalDateSchema = z.string().refine(isJournalDate, 'must be a real date, YYYY-MM-DD');

/** PATCH /api/spaces/:space/journal-settings — space admin, cookie-only. `folder: null` turns the journal off. */
export const updateJournalSettingsBodySchema = z.object({
  folder: z.string().max(MAX_JOURNAL_FOLDER_LENGTH).nullable(),
  /** Id of one of the space's page templates; null/absent: the built-in content. */
  template: z.string().max(100).nullable().optional(),
});
export type UpdateJournalSettingsBody = z.infer<typeof updateJournalSettingsBodySchema>;

/** SpaceInfo.journal: present only while the journal is on. */
export interface JournalSettings {
  folder: string;
  /** Id of the template a new day page is made from; absent: the built-in content. */
  template?: string;
}

export interface JournalDay {
  date: string;
  id: string;
  path: string;
  title: string;
}

/** GET /api/spaces/:space/journal */
export interface JournalListResponse {
  folder: string;
  days: JournalDay[];
}

/** POST /api/spaces/:space/journal/:date */
export interface JournalDayResponse extends JournalDay {
  created: boolean;
}
