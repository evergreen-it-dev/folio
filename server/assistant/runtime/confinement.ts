import type { RunAssistantInput } from './types.js';

/**
 * A run on a space-level OpenAI-compatible connection is confined to that space: the connection's URL was set by the
 * space's admin, who is not necessarily trusted by every member, so the model behind it must not reach the member's
 * other spaces nor a restricted page of this one (tools.ts, McpActor.confineSpace), nor be told what earlier, unconfined
 * runs of the conversation read there (harness.ts, ai_runs.confined_space). A public-site run is already confined to its
 * one space.
 */
export function confinementOf(input: Pick<RunAssistantInput, 'route' | 'space' | 'publicSpace'>): string | null {
  if (input.route.provider !== 'openai' || input.route.scope !== 'space' || input.publicSpace) return null;
  if (!input.space) throw new Error('A run on a space connection needs its space');
  return input.space;
}

/** For the prompt of a confined run whose conversation has turns it is not given, so that it does not guess about them. */
export const WITHHELD_HISTORY_NOTE =
  'Earlier messages of this conversation are not shown to you, because they may come from outside this space. ' +
  'If the user refers to them, say that you cannot see them here and ask for what you need.';
