/**
 * js-yaml hands out one shared object per alias (`*name`), so a few hundred bytes can stand for millions of values once
 * something walks, copies or prints them. Every YAML text that Folio takes from people is read through loadYaml.
 */
import type { LoadOptions } from 'js-yaml';

/** js-yaml 4 stops here by itself, but does not count what aliases nest; the version 3 that reads front matter has no limit. */
const MAX_DEPTH = 100;

/** `load(text)`. Throws when the value, with every alias written out, is much larger than its text, deeper than MAX_DEPTH, or holds itself. */
export function loadYaml(load: (text: string, options: LoadOptions) => unknown, text: string, options: LoadOptions = {}): unknown {
  // A text without aliases stays below three times its length; the constant leaves room for a few shared blocks in a small one.
  let left = 10_000 + 3 * text.length;
  const spend = (value: unknown): void => {
    left -= 1 + (typeof value === 'string' || value instanceof Uint8Array ? value.length : value instanceof Date ? 10 : 0);
    if (left < 0) throw new Error('its aliases stand for too much data');
  };
  const walk = (value: unknown, depth: number): void => {
    spend(value);
    if (value === null || typeof value !== 'object' || value instanceof Date || value instanceof Uint8Array) return;
    if (depth === MAX_DEPTH) throw new Error('it is nested too deeply');
    for (const [key, item] of Object.entries(value)) {
      if (!Array.isArray(value)) spend(key);
      walk(item, depth + 1);
    }
  };
  const listener: LoadOptions['listener'] = (event, state) => {
    // A list or binary value used as a key is joined into a string while js-yaml still parses: count it before that.
    const value: unknown = event === 'close' ? state.result : undefined;
    if (Array.isArray(value)) value.forEach(spend);
    else if (value instanceof Uint8Array) spend(value);
  };
  const data = load(text, { ...options, listener });
  walk(data, 0);
  return data;
}
