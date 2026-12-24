/** The exact text edit_page quotes for decomposed letters, as files from a Mac may hold them: every escape can be copied back. */
import { describe, expect, it } from 'vitest';
import { applyPageEdits } from './pageEdits.js';

const replace = async (text: string, oldText: string) => (await applyPageEdits(text, [{ op: 'replace', oldText, newText: 'x' }])).text;

describe('edit_page on decomposed Korean and Cyrillic', () => {
  it.each(['설치', '\u0439\u043e\u0434'])('names the exact text of %s', async (word) => {
    const page = `a ${word.normalize('NFD')} b\n`;
    const message = await replace(page, word).catch((err: Error) => err.message);
    const exact = JSON.parse(/JSON string: (".*")/.exec(message)![1]) as string;
    expect(await replace(page, exact)).toBe('a x b\n');
  });
});
