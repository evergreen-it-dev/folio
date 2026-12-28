/**
 * Everything a loop-driven provider run needs before the first model request:
 * the same workspace, tools and prompt as a Cursor run, plus the plain-text
 * history of the conversation (Cursor keeps that in its own agent state).
 */
import type { SDKMessage } from '@cursor/sdk';
import { openPagesOnly } from '../../access/roles.js';
import { effectivePageRole } from '../../auth/session.js';
import { requireEntry } from '../../storage.js';
import { buildAssistantTools } from '../tools.js';
import { prepareAssistantWorkspace } from '../workspace.js';
import * as assistantStore from '../store.js';
import { runAgentLoop, chatToolDefinitions, type ChatModel, type ChatModelSeed } from './agentLoop.js';
import { withCap } from './common.js';
import { confinementOf, WITHHELD_HISTORY_NOTE } from './confinement.js';
import { buildReplayHistory, REPLAY_MAX_MESSAGES } from './history.js';
import { HARDENED_PROMPT_ADDITION } from './guard/prompt.js';
import { buildAssistantPromptParts } from './prompt.js';
import { providerHarnessTier } from './tier.js';
import type { RunAssistantInput } from './types.js';

export async function runWithChatModel(input: RunAssistantInput, createModel: (seed: ChatModelSeed) => ChatModel): Promise<string> {
  const confineSpace = confinementOf(input);
  const user = confineSpace === null ? input.user : openPagesOnly(input.user);
  // The page that is open may be a restricted one: the model is then not told about it.
  const pageId = input.pageId && confineSpace !== null && !(await effectivePageRole(user, await requireEntry(input.pageId))) ? null : input.pageId;
  const workspace = await prepareAssistantWorkspace({
    user,
    conversationId: input.conversation.id,
    runMode: input.runMode,
    currentPath: input.currentPath,
    localDate: input.localDate,
    space: input.space,
    pageId,
    publicSpace: input.publicSpace ?? null,
  });
  const toolsHandle = await buildAssistantTools(input.user, input.runMode, {
    runId: input.runId,
    conversationId: input.conversation.id,
    space: input.space,
    pageId: input.pageId,
    publicSpace: input.publicSpace ?? null,
    confineSpace,
    onToolFinished: input.onToolFinished,
  });
  input.onMilestone?.('tools-ready');
  try {
    const parts = buildAssistantPromptParts(workspace, input.runMode, input.message);
    const tier = providerHarnessTier(input.route.provider);
    // One more than the replay limit: the newest row is the message that started this run.
    const rows = await assistantStore.listRecentMessages(input.conversation.id, REPLAY_MAX_MESSAGES + 1, confineSpace);
    const withheld = confineSpace !== null && (await assistantStore.hasMessagesOutside(input.conversation.id, confineSpace));
    const model = createModel({
      system: { stable: tier === 'hardened' ? `${parts.stable}\n\n${HARDENED_PROMPT_ADDITION}` : parts.stable, volatile: withheld ? `${parts.volatile}\n\n${WITHHELD_HISTORY_NOTE}` : parts.volatile },
      history: buildReplayHistory(rows),
      userMessage: input.message,
      tools: chatToolDefinitions(toolsHandle.tools),
    });
    input.onMilestone?.('agent-ready');
    return await runAgentLoop({
      model,
      tools: toolsHandle.tools,
      runMode: input.runMode,
      signal: input.signal,
      totalTimeoutMs: input.totalTimeoutMs,
      idleTimeoutMs: input.idleTimeoutMs,
      onTextDelta: input.onTextDelta,
      onTool: input.onTool,
      onUpdate: input.onUpdate,
      onMilestone: input.onMilestone,
      tier,
      providerSecret: input.route.secret,
      requestApproval: input.requestApproval,
      onGuard: input.onGuard,
      // runs.ts shows "thinking" for this message; only its type is read.
      onWaitingForModel: () => input.onEvent?.({ type: 'thinking' } as SDKMessage),
    });
  } finally {
    await withCap(toolsHandle.close(), 5_000);
  }
}
