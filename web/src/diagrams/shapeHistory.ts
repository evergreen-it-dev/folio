/**
 * View model of the board's right-click "History" card: who added a shape, who last
 * edited it and who reacted. Pure — reads the folio* stamps written by boardYdoc.ts
 * (`customData.folioCreatedBy/At/UpdatedBy`) and the reactions index.
 */
import type { ReactionIndex } from './reactionsModel';

export interface ShapeHistory {
  createdBy: string | null;
  createdAt: number | null;
  updatedBy: string | null;
  /** The element's built-in `updated` timestamp. */
  updatedAt: number | null;
  /** Emoji -> user ids, in the index's order. */
  reactions: { emoji: string; userIds: string[] }[];
}

interface HistoryElement {
  id: string;
  updated?: number;
  customData?: Record<string, unknown>;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
// Anything before 2000 is a placeholder (seeded shapes carry tiny `updated` values), not a real edit time.
const num = (v: unknown): number | null => (typeof v === 'number' && v > 946_684_800_000 ? v : null);

export function shapeHistory(element: HistoryElement, reactions: ReactionIndex | null): ShapeHistory {
  const data = element.customData ?? {};
  return {
    createdBy: str(data.folioCreatedBy),
    createdAt: num(data.folioCreatedAt),
    updatedBy: str(data.folioUpdatedBy),
    updatedAt: num(element.updated),
    reactions: [...(reactions?.get(element.id) ?? [])].map(([emoji, userIds]) => ({ emoji, userIds })),
  };
}

/** Name for a stored user id: `you` for the viewer, a known name, the guest's own name, else null. */
export function resolveUserName(
  id: string,
  names: Readonly<Record<string, string>>,
  selfId: string,
  youLabel: string,
): string | null {
  if (id === selfId) return youLabel;
  if (names[id]) return names[id];
  return id.startsWith('guest:') ? id.slice('guest:'.length) || null : null;
}
