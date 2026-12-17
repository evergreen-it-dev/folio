import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Only a page made with «+» (sidebar, tree row) or from a template opens in the space's new-page mode. A duplicate, a
 * copy, an agent-section row, a new template and the welcome wizard do not: guard the call sites so a later edit does
 * not quietly widen it again (PR #55 had made all of them open in Source).
 */
const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

describe('who asks for the new-page mode', () => {
  it('the sidebar, the tree row and the quick switcher (a blank page made by hand) do', () => {
    for (const file of ['sidebar/Sidebar.tsx', 'sidebar/TreeRow.tsx', 'switcher/QuickSwitcher.tsx']) expect(read(file)).toContain('useNewPageOpenState(space)');
  });

  it('the agent section, the templates section and the welcome wizard do not', () => {
    for (const file of ['sidebar/AgentSection.tsx', 'templates/TemplatesSection.tsx', 'onboarding/Onboarding.tsx']) expect(read(file)).not.toContain('routes/newPage');
  });

  it('duplicate and copy-to navigate without a state', () => {
    const tree = read('sidebar/TreeRow.tsx');
    expect(tree).toContain('navigate(`/s/${space}/p/${copied.id}`);');
    expect(tree).toContain('navigate(`/s/${copied.space}/p/${copied.id}`);');
  });

  it('the welcome wizard keeps opening its first document in Live edit', () => {
    expect(read('onboarding/Onboarding.tsx')).toContain('{ state: { startEditing: kind === \'doc\' } }');
  });
});
