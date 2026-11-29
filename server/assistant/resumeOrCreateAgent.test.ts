import { describe, expect, it, vi } from 'vitest';
import { resumeOrCreateAgent } from './cursorRuntime.js';

type Sdk = Parameters<typeof resumeOrCreateAgent>[0];

function fakeSdk(createError: Error | null) {
  const agent = { agentId: 'agent-1' };
  let created = false;
  const resume = vi.fn(async () => {
    if (!created) throw new Error('Agent agent-1 not found');
    return agent;
  });
  const create = vi.fn(async () => {
    // A warm-up created the same agent between the failed resume and this create.
    created = true;
    if (createError) throw createError;
    return agent;
  });
  return { sdk: { Agent: { resume, create } } as unknown as Sdk, resume, create, agent };
}

describe('resumeOrCreateAgent', () => {
  it('creates the agent when there is none yet', async () => {
    const { sdk, create, agent } = fakeSdk(null);
    await expect(resumeOrCreateAgent(sdk, 'agent-1', {} as never)).resolves.toBe(agent);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['current SDK message', 'Agent agent-1 already exists'],
    ['older SQLite error', 'SQLITE_CONSTRAINT: UNIQUE constraint failed: agents.agent_id'],
  ])('resumes the agent when a parallel warm-up created it first (%s)', async (_name, message) => {
    const { sdk, resume, agent } = fakeSdk(new Error(message));
    await expect(resumeOrCreateAgent(sdk, 'agent-1', {} as never)).resolves.toBe(agent);
    expect(resume).toHaveBeenCalledTimes(2);
  });

  it('passes any other create error through', async () => {
    const { sdk } = fakeSdk(new Error('invalid api key'));
    await expect(resumeOrCreateAgent(sdk, 'agent-1', {} as never)).rejects.toThrow('invalid api key');
  });
});
