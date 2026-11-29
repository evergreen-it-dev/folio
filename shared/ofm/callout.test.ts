import { describe, expect, it } from 'vitest';
import { CALLOUT_COLORS, isSingleEmoji, matchCalloutLine, matchCalloutMarker, parseCalloutColor, rewriteCalloutMeta } from './callout.js';

describe('callout metadata', () => {
  it('reads an emoji and a colour after the type, in any order, each optional', () => {
    expect(matchCalloutMarker('[!note|🚀|purple] Title')).toMatchObject({ type: 'note', emoji: '🚀', color: 'purple', fold: null, length: '[!note|🚀|purple]'.length });
    expect(matchCalloutMarker('[!note|purple|🚀]')).toMatchObject({ emoji: '🚀', color: 'purple' });
    expect(matchCalloutMarker('[!tip|🔥]')).toMatchObject({ type: 'tip', emoji: '🔥', color: null });
    expect(matchCalloutMarker('[!note|green]')).toMatchObject({ emoji: null, color: 'green' });
    expect(matchCalloutMarker('[!note|Gray]')).toMatchObject({ color: 'grey' });
  });

  it('keeps the fold sign after the bracket and the title after it', () => {
    expect(matchCalloutMarker('[!note|🚀|purple]- Title')).toMatchObject({ fold: '-', length: '[!note|🚀|purple]-'.length });
    expect(matchCalloutLine('[!note|🚀]+ My title')).toMatchObject({ fold: '+', title: 'My title', emoji: '🚀' });
  });

  it('ignores unknown pieces (Obsidian metadata) but still reads the callout', () => {
    expect(matchCalloutMarker('[!note|wide]')).toMatchObject({ type: 'note', emoji: null, color: null });
    expect(matchCalloutMarker('[!note|wide|blue|🚀|x]')).toMatchObject({ color: 'blue', emoji: '🚀' });
    expect(matchCalloutMarker('[!note|]')).toMatchObject({ type: 'note' });
  });

  it('does not break plain markers, toggles or non-markers', () => {
    expect(matchCalloutMarker('[!NOTE]')).toMatchObject({ type: 'note', emoji: null, color: null, length: 7 });
    expect(matchCalloutMarker('[!toggle]- Head')).toMatchObject({ type: 'toggle', fold: '-' });
    expect(matchCalloutMarker('[!note|🚀]x')).toBeNull();
    expect(matchCalloutMarker('[!note|🚀')).toBeNull();
    expect(matchCalloutMarker('[!note|a\nb]')).toBeNull();
  });

  it('accepts exactly one emoji grapheme', () => {
    for (const ok of ['🚀', '❤️', '👨‍👩‍👧', '🇺🇦', '1️⃣', '👍🏽']) expect(isSingleEmoji(ok), ok).toBe(true);
    for (const no of ['', 'a', '12', '🚀🔥', '🚀 ', 'purple']) expect(isSingleEmoji(no), no).toBe(false);
    expect(parseCalloutColor('magenta')).toBeNull();
    // The callout palette is wider than the status badge one.
    for (const c of CALLOUT_COLORS) expect(matchCalloutMarker(`[!note|${c}]`), c).toMatchObject({ color: c });
    expect(CALLOUT_COLORS.length).toBe(11);
  });

  it('rewrites only the emoji and colour, keeping foreign pieces verbatim', () => {
    expect(rewriteCalloutMeta('', { emoji: '🚀', color: 'purple' })).toBe('|🚀|purple');
    expect(rewriteCalloutMeta('|🚀|purple', { color: null })).toBe('|🚀');
    expect(rewriteCalloutMeta('|wide|🚀', { emoji: '🔥' })).toBe('|🔥|wide');
    expect(rewriteCalloutMeta('|wide|🚀|red', { emoji: null, color: null })).toBe('|wide');
    expect(rewriteCalloutMeta('|🚀', {})).toBe('|🚀');
  });
});
