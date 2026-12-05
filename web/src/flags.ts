/**
 * Client feature flags: switches for work that is built but not yet on.
 *
 * A flag has a default written here and nowhere else (there is no server side:
 * a flag is a decision about this build of the client). Two ways to override it,
 * for testing and for turning something on for one browser:
 *
 *   - the address: `?flag.tableLiveWrite=1` (or `=0`) wins over everything, in a
 *     development build only: in production a link must not switch behaviour
 *     for whoever opens it;
 *   - local storage: `localStorage['folio:flag:tableLiveWrite'] = '1'`
 *     (`'0'` turns a flag that is on by default off), kept across reloads.
 *
 * `flag(name)` reads both on every call, so it is cheap to call where it is
 * needed and a test can flip a flag by setting the storage key. Anything
 * unreadable (storage blocked, no `window`) means the default. Add a flag by
 * adding a line to `FLAG_DEFAULTS`; retiring one is deleting its line and the
 * branches that read it.
 */

/** Every flag, with its default. */
export const FLAG_DEFAULTS = {
  /** Table cells write into the document on every keystroke instead of when the cell closes (editor cleanup, stage 4, step 10). */
  tableLiveWrite: true,
} as const;

export type FlagName = keyof typeof FLAG_DEFAULTS;

const STORAGE_PREFIX = 'folio:flag:';
const QUERY_PREFIX = 'flag.';

function parse(value: string | null | undefined): boolean | null {
  if (value === null || value === undefined) return null;
  const v = value.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'off') return false;
  return null;
}

/** Whether `name` is on: the address, then local storage, then the default. */
export function flag(name: FlagName): boolean {
  if (import.meta.env?.DEV) {
    try {
      const fromQuery = parse(new URLSearchParams(globalThis.location?.search ?? '').get(QUERY_PREFIX + name));
      if (fromQuery !== null) return fromQuery;
    } catch {
      /* no location: fall through */
    }
  }
  try {
    const fromStorage = parse(globalThis.localStorage?.getItem(STORAGE_PREFIX + name));
    if (fromStorage !== null) return fromStorage;
  } catch {
    /* storage blocked: fall through */
  }
  return FLAG_DEFAULTS[name];
}

/** Keeps a flag on or off in this browser (`null` goes back to the default). For a console, a settings screen or a test. */
export function setFlag(name: FlagName, value: boolean | null): void {
  try {
    if (value === null) globalThis.localStorage?.removeItem(STORAGE_PREFIX + name);
    else globalThis.localStorage?.setItem(STORAGE_PREFIX + name, value ? '1' : '0');
  } catch {
    /* storage blocked: nothing to keep it in */
  }
}
