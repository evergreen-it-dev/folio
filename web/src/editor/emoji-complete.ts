/**
 * Emoji input: `:name` shortcodes, the `((` quick trigger, and `:name:`
 * closing-colon expansion.
 *
 * Everything that decides *what* matches lives here as pure functions so the
 * CodeMirror source and the table-cell dropdown can share one implementation
 * and one set of tests.
 */
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { insertCompletionText, pickedCompletion } from '@codemirror/autocomplete';
import { EditorView } from '@codemirror/view';
import { Facet, type Extension } from '@codemirror/state';
import { DEFAULT_EMOJI_FAVORITES } from '../../../shared/contracts';
import { rankEmoji, findEmojiTrigger, closingColonExpansion, rememberEmoji } from './emoji-search';

// The pure half moved to `emoji-search.ts`; everything is still importable from here.
export * from './emoji-search';

/* ------------------------------------------------------------ favourites -- */

/**
 * Favourites come from the shared `useEmojiFavorites()` hook, which is bound to
 * React and react-query. The completion source and the table-cell dropdown are
 * plain DOM, so `PageEditor` reads the hook once and pushes the list in here.
 */
export const emojiFavouritesFacet = Facet.define<readonly string[], readonly string[]>({
  combine: (values) => values[values.length - 1] ?? DEFAULT_EMOJI_FAVORITES,
});

/* ------------------------------------------------------------ codemirror -- */

interface EmojiCompletion extends Completion {
  folioEmoji?: string;
}

/** `:name` and `((` completions inside the document. */
export function emojiCompletions(context: CompletionContext): CompletionResult | null {
  const line = context.state.doc.lineAt(context.pos);
  const trigger = findEmojiTrigger(line.text.slice(0, context.pos - line.from));
  if (!trigger) return null;

  const favourites = context.state.facet(emojiFavouritesFacet);
  const options: EmojiCompletion[] = rankEmoji(trigger.query, favourites).map((entry) => ({
    label: entry.name,
    // No `detail`: the glyph is already the row icon, and CodeMirror would
    // render it a second time on the right.
    apply: applyEmoji(entry.emoji, trigger.triggerLength),
    folioEmoji: entry.emoji,
  }));
  if (options.length === 0) return null;

  return {
    from: line.from + trigger.from,
    to: context.pos,
    options,
    filter: false,
  };
}

function applyEmoji(emoji: string, triggerLength: number): Completion['apply'] {
  return (view: EditorView, completion: Completion, from: number, to: number) => {
    rememberEmoji(emoji);
    view.dispatch({
      ...insertCompletionText(view.state, emoji, from - triggerLength, to),
      annotations: pickedCompletion.of(completion),
    });
  };
}

/**
 * Typing the closing `:` of a full `:name:` replaces it immediately, without
 * going through the completion list.
 */
export function emojiClosingColon(): Extension {
  return EditorView.inputHandler.of((view, from, to, text) => {
    if (text !== ':') return false;
    const line = view.state.doc.lineAt(from);
    const expansion = closingColonExpansion(line.text.slice(0, from - line.from));
    if (!expansion) return false;
    rememberEmoji(expansion.emoji);
    view.dispatch({
      changes: { from: line.from + expansion.from, to, insert: expansion.emoji },
      userEvent: 'input.type',
    });
    return true;
  });
}

/** The emoji for a completion row, used by the shared option renderer. */
export function emojiOf(completion: Completion): string | undefined {
  return (completion as EmojiCompletion).folioEmoji;
}
