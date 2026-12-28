/**
 * What `read` returns, or `otherwise` when it throws. The parsers of a page walk its tree by recursion, so text that is
 * nested some thousand levels deep overflows the stack, and an error while the page is drawn takes it away from every reader.
 */
export function orElse<T>(read: () => T, otherwise: T): T {
  try {
    return read();
  } catch (error) {
    console.error('[folio] page text not read:', error);
    return otherwise;
  }
}
