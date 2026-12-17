import { z } from 'zod';

/**
 * How a page opens right after a person creates it with «+» or from a template (never for any other way into a
 * page). `reading` is Folio's long-standing behaviour: the page opens read-only and the person clicks Edit.
 */
export const newPageModeSchema = z.enum(['reading', 'live', 'source']);
export type NewPageMode = z.infer<typeof newPageModeSchema>;

export const DEFAULT_NEW_PAGE_MODE: NewPageMode = 'reading';

/** The value, or null when it is not one of the three modes. */
export function parseNewPageMode(raw: unknown): NewPageMode | null {
  const parsed = newPageModeSchema.safeParse(typeof raw === 'string' ? raw.trim().toLowerCase() : raw);
  return parsed.success ? parsed.data : null;
}

/** PATCH /api/spaces/:space/new-page-mode (space admin). `null` removes the override: the space follows the instance default. */
export const updateNewPageModeBodySchema = z.object({ newPageMode: newPageModeSchema.nullable() });
export type UpdateNewPageModeBody = z.infer<typeof updateNewPageModeBodySchema>;
