/**
 * The `::pagetree{depth=N}` leaf directive, as ONE line of text: what makes a
 * line the directive and which depth it carries. Read by the editor's live
 * decorations (web/src/editor/live-decorations.ts) and by its Lezer extension
 * (web/src/editor/pagetree-syntax.ts), so the two cannot disagree on a line.
 */

/** Default / clamp range for the `::pagetree{depth=N}` directive. */
export const PAGETREE_DEFAULT_DEPTH = 2;
export const PAGETREE_MIN_DEPTH = 1;
export const PAGETREE_MAX_DEPTH = 5;

const PAGETREE_LINE = /^::pagetree(?:\{([^}]*)\})?$/;
const DEPTH_ATTR = /(?:^|\s)depth\s*=\s*"?(\d+)"?/;

/**
 * Parse a `::pagetree{depth=N}` leaf directive line. Returns the clamped depth,
 * or null when the line is not exactly that directive. Trailing/leading spaces
 * are tolerated; anything else on the line (prose around it) makes it not a
 * standalone directive, so it stays as source.
 */
export function parsePagetreeLine(lineText: string): { depth: number } | null {
  const match = PAGETREE_LINE.exec(lineText.trim());
  if (!match) return null;
  const attrs = match[1] ?? '';
  const depthMatch = DEPTH_ATTR.exec(attrs);
  const raw = depthMatch ? Number.parseInt(depthMatch[1], 10) : PAGETREE_DEFAULT_DEPTH;
  const depth = Math.max(PAGETREE_MIN_DEPTH, Math.min(PAGETREE_MAX_DEPTH, raw));
  return { depth };
}
