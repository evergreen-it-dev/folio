/** The comment keyboard shortcut; no editor library, so a table cell can test for it too. */
/** ⌘⌥M / Ctrl+Alt+M, read from the physical key: Alt+M types «µ» on a Mac and is dead under AltGr layouts. */
export function isCommentShortcut(event: KeyboardEvent): boolean {
  return event.code === 'KeyM' && (event.metaKey || event.ctrlKey) && event.altKey && !event.shiftKey;
}
