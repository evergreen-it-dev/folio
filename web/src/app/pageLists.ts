/** Lists in localStorage that hold page titles. Each account has its own, so that two tabs with two accounts never share one. */
const LISTS = ['folio:recents', 'folio:compare'] as const;

export function pageListKey(list: (typeof LISTS)[number], user: string | undefined): string {
  return `${list}:${user ?? ''}`;
}

/** Deletes the lists of everybody but `user`, and those of earlier versions, which say nothing of their owner. */
export function keepPageListsOf(user: string | null): void {
  try {
    for (const key of Object.keys(localStorage)) {
      const list = LISTS.find((name) => key === name || key.startsWith(`${name}:`));
      if (list && (user === null || key !== pageListKey(list, user))) localStorage.removeItem(key);
    }
  } catch { /* Browser storage may be disabled. */ }
}
