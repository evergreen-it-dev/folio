/**
 * Words a person may type, paste or import for a checkbox, besides `[x]`,
 * `x`, `true` and `1`. Data, one line per language.
 */
export const YES_WORDS: readonly string[] = [
  'yes',
  'так',
  'sí',
  'sim',
  'oui',
  'ja',
];

export const NO_WORDS: readonly string[] = [
  'no',
  'ні',
  'não',
  'non',
  'nein',
];

const CHECKED_TEXT = new Set(['[x]', 'x', 'true', '1', ...YES_WORDS]);

/** Whether typed, pasted or imported text means a ticked checkbox. Table files themselves hold only `[x]` / `[ ]`. */
export function isCheckedText(text: string): boolean {
  return CHECKED_TEXT.has(text.trim().toLowerCase());
}
