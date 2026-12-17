/**
 * The instance default for how a freshly created page opens: env FOLIO_NEW_PAGE_MODE = reading | live | source
 * (default reading). A space may override it (spaces.new_page_mode, migration 071); the effective value is what
 * SpaceInfo reports and what the client acts on.
 */
import { DEFAULT_NEW_PAGE_MODE, parseNewPageMode, type NewPageMode } from '../shared/newPageMode.js';

/** Reads the env value; an unset or empty one is the default silently, an invalid one is the default with a warning. */
export function resolveInstanceNewPageMode(raw: string | undefined, warn: (message: string) => void = (m) => console.warn(m)): NewPageMode {
  if (raw === undefined || raw.trim() === '') return DEFAULT_NEW_PAGE_MODE;
  const mode = parseNewPageMode(raw);
  if (mode) return mode;
  warn(`FOLIO_NEW_PAGE_MODE="${raw}" is not one of reading, live, source; using "${DEFAULT_NEW_PAGE_MODE}"`);
  return DEFAULT_NEW_PAGE_MODE;
}

let cached: NewPageMode | null = null;

/** The instance default, read from the environment once (and warned about once). */
export function instanceNewPageMode(): NewPageMode {
  cached ??= resolveInstanceNewPageMode(process.env.FOLIO_NEW_PAGE_MODE);
  return cached;
}

/** For tests that change the environment. */
export function resetInstanceNewPageModeCache(): void {
  cached = null;
}

/** The mode a space actually uses: its own override, else the instance default. */
export function effectiveNewPageMode(override: string | null | undefined): NewPageMode {
  return parseNewPageMode(override) ?? instanceNewPageMode();
}
