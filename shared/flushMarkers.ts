/**
 * Wrap `content` in an inline marker pair (`**`, `*`, `_`, `~~`, `` ` ``) with
 * the markers flush against the text. CommonMark/GFM only read a closer that
 * is right-flanking (and an opener that is left-flanking), so `**text **` is
 * not bold: the page shows the stars literally. Whitespace (a space, a
 * non-breaking space, a line break) at either edge therefore moves OUTSIDE
 * the pair: `**text **` becomes `**text** `.
 *
 * Blank content has nothing to mark and is returned untouched.
 */
export function wrapFlush(open: string, content: string, close: string = open): string {
  const text = content.trim();
  if (!text) return content;
  const start = content.length - content.trimStart().length;
  return `${content.slice(0, start)}${open}${text}${close}${content.slice(start + text.length)}`;
}
