/**
 * remark-gfm with a bound on its address search. For each punctuation mark in a URL the tokenizer looks whether only
 * punctuation follows, so 60,000 dots after `https://example.com/` take it tens of seconds. A text with such a run is
 * parsed without automatic links; `[text](url)` and `<url>` stay links. Import this one, not `remark-gfm`.
 */
import gfm from 'remark-gfm';
import type { Processor } from 'unified';

/** What may end a URL without being part of it. */
const LONG_TRAIL = /(?:[!"'),.:;?\]_*~]|&[a-z]+;){100}/i;
const NO_AUTOLINKS = { disable: { null: ['wwwAutolink', 'protocolAutolink', 'emailAutolink'] } };

function hasCostlyUrl(text: string): boolean {
  return (text.match(/\S{100,}/g) ?? []).some((word) => /:\/\/|www\./i.test(word) && LONG_TRAIL.test(word));
}

export default function remarkGfm(this: Processor): void {
  gfm.call(this as never);
  const parse = this.parser as ((text: string, file: unknown) => never) | undefined;
  if (!parse) return;
  const data = this.data() as { micromarkExtensions: object[]; fromMarkdownExtensions: object[] };
  this.parser = (text: string, file: unknown) => {
    if (!hasCostlyUrl(text)) return parse(text, file);
    const { micromarkExtensions, fromMarkdownExtensions } = data;
    data.micromarkExtensions = [...micromarkExtensions, NO_AUTOLINKS];
    // The second address search, on the text of the finished tree: the only GFM extension with a transform.
    data.fromMarkdownExtensions = fromMarkdownExtensions.flat().filter((extension) => !('transforms' in extension));
    try {
      return parse(text, file);
    } finally {
      Object.assign(data, { micromarkExtensions, fromMarkdownExtensions });
    }
  };
}
