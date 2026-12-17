import type { AssistantProviderId } from '../../../shared/contracts.js';

export type HarnessTier = 'native' | 'hardened';

/** Providers whose models bring no safety harness of their own get the hardened agent loop. */
export function providerHarnessTier(provider: AssistantProviderId | string): HarnessTier {
  return provider === 'minimax' || provider === 'openai' ? 'hardened' : 'native';
}
