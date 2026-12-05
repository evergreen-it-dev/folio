import { Text } from '@codemirror/state';
import { GFM, parser } from '@lezer/markdown';
import { unified } from 'unified';
import rehypeStringify from 'rehype-stringify';
import type { Root } from 'hast';
import { describe, expect, it } from 'vitest';
import { DEFAULT_HIGHLIGHT_COLOR, rehypeHighlight } from '@shared/highlight';
import { resolvePaletteToken } from '@shared/palette';
import { parseHighlightAttr } from '@shared/highlightAttr';
import { FolioHighlight } from './highlight-syntax';
import { computeInlineSpecs } from './live-decorations';
import { applyFormatEdit, highlightColorEdit, inlineFormatEdit, runsOf } from './format';
import { parseInlineSpans } from './table/model/gfm-table';

const md = parser.configure([GFM, FolioHighlight]);

/** Reading mode: the colour class of the one highlight in `source`, and what text is left around it. */
function reading(source: string): { color: string | null; text: string } {
  const tree: Root = { type: 'root', children: [{ type: 'text', value: source }] };
  rehypeHighlight()(tree);
  const html = unified().use(rehypeStringify).stringify(tree) as unknown as string;
  const m = /folio-hl-(\w+)/.exec(html);
  return { color: m ? m[1] : null, text: html.replace(/<[^>]+>/g, '') };
}

/** Live decorations: the colour modifier on the highlight mark, or 'default' when it has none. */
function liveColor(source: string): string | null {
  const doc = Text.of([source]);
  const specs = computeInlineSpecs({
    doc,
    tree: md.parse(source),
    selection: [{ from: source.length, to: source.length }],
    ranges: [{ from: 0, to: doc.length }],
    live: true,
  });
  const mark = specs.find((s) => s.kind === 'mark' && s.cls.startsWith('cm-md-mark'));
  if (!mark || mark.kind !== 'mark') return null;
  return /cm-md-mark--(\w+)/.exec(mark.cls)?.[1] ?? 'default';
}

const hiddenAttr = (source: string): boolean => {
  const doc = Text.of([source]);
  const specs = computeInlineSpecs({
    doc,
    tree: md.parse(source),
    selection: [{ from: 0, to: 0 }],
    ranges: [{ from: 0, to: doc.length }],
    live: true,
  });
  return specs.some((s) => s.kind === 'hide' && /^\{\./.test(source.slice(s.from, s.to)));
};

const cell = (source: string) => parseInlineSpans(source).find((s) => s.type === 'mark');

describe('highlight colour attribute: one rule', () => {
  it('parseHighlightAttr takes any case and the same name characters as reading', () => {
    expect(parseHighlightAttr('{.green}')).toEqual({ length: 8, name: 'green' });
    expect(parseHighlightAttr('{.Green} tail')).toEqual({ length: 8, name: 'Green' });
    expect(parseHighlightAttr('{.GREEN}')?.name).toBe('GREEN');
    expect(parseHighlightAttr('{.my-color_2}')?.name).toBe('my-color_2');
    expect(parseHighlightAttr('{.1x}')).toBeNull();
    expect(parseHighlightAttr(' {.green}')).toBeNull();
    expect(parseHighlightAttr('{.green')).toBeNull();
  });

  it.each(['{.Green}', '{.GREEN}'])('Lezer parser: %s is a HighlightAttr node', (attr) => {
    const src = `==x==${attr}`;
    const names: string[] = [];
    md.parse(src).iterate({ enter: (n) => void names.push(n.name) });
    expect(names).toContain('HighlightAttr');
  });

  it.each([
    ['{.Green}', 'green'],
    ['{.GREEN}', 'green'],
    ['{.Gray}', 'grey'],
  ])('live decorations colour %s', (attr, canonical) => {
    expect(liveColor(`==x==${attr}`)).toBe(canonical);
  });

  it('live decorations hide a mixed-case attribute off the caret line', () => {
    expect(hiddenAttr('==x=={.Green}')).toBe(true);
  });

  it.each(['{.Green}', '{.GREEN}'])('toolbar run scanner: %s is a green run covering the attribute', (attr) => {
    const [run] = runsOf(`==x==${attr}`, 'highlight');
    expect(run.color).toBe('green');
    expect(run.outerTo).toBe(`==x==${attr}`.length);
    // Untouched, the text is carried over verbatim.
    expect(run.close).toBe(`==${attr}`);
  });

  it.each(['{.Green}', '{.GREEN}'])('table cell tokenizer: %s', (attr) => {
    const span = cell(`==x==${attr}`);
    expect(span?.text).toBe('x');
    expect(span?.color?.toLowerCase()).toBe('green');
  });

  it('a name outside the palette is consumed as the attribute and highlights in the default colour (as in reading)', () => {
    expect(reading('==x=={.my-color}')).toEqual({ color: 'yellow', text: 'x' });
    expect(liveColor('==x=={.my-color}')).toBe('default');
    expect(hiddenAttr('==x=={.my-color}')).toBe(true);
    const [run] = runsOf('==x=={.my-color}', 'highlight');
    expect(run.color).toBeUndefined();
    expect(run.outerTo).toBe('==x=={.my-color}'.length);
    expect(cell('==x=={.my-color}')?.text).toBe('x');
  });

  it('reading and every editor place agree on one set of strings', () => {
    const attrs = ['{.green}', '{.Green}', '{.GREEN}', '{.gray}', '{.Cyan}', '{.my-color}', '{.nope}', '{.red_1}'];
    // The editor's "no colour" is reading's default colour.
    const asReading = (c: string | null | undefined) => resolvePaletteToken(c === 'default' ? null : c) ?? DEFAULT_HIGHLIGHT_COLOR;
    for (const attr of attrs) {
      const src = `==x==${attr}`;
      const read = reading(src);
      // Reading consumed the whole attribute; the editor consumes the same span.
      expect(read.text, src).toBe('x');
      expect(runsOf(src, 'highlight')[0].outerTo, src).toBe(src.length);
      expect(asReading(liveColor(src)), src).toBe(read.color);
      expect(asReading(runsOf(src, 'highlight')[0].color), src).toBe(read.color);
      expect(asReading(cell(src)?.color), src).toBe(read.color);
    }
  });
});

describe('highlight colour attribute: writing', () => {
  it('a colour change inside {.Green} writes the lower-case name; the rest of the run gets {.green}', () => {
    // Whole run recoloured: the name is replaced by the picked one.
    expect(applyFormatEdit('==abc=={.Green}', highlightColorEdit('==abc=={.Green}', 2, 5, 'red'))).toBe('==abc=={.red}');
    // Part of the run recoloured: head and tail keep the run's colour, spelled in lower case.
    const text = '==abc def ghi=={.Green}';
    const out = applyFormatEdit(text, highlightColorEdit(text, 6, 9, 'red'));
    expect(out).toBe('==abc=={.green} ==def=={.red} ==ghi=={.green}');
    expect(out).not.toContain('Green');
  });

  it('a {.Green} run that is not recoloured is left as written when the text next to it is edited', () => {
    const text = 'bold ==x=={.Green} tail';
    const edit = inlineFormatEdit(text, 0, 4, 'bold');
    expect(applyFormatEdit(text, edit)).toBe('**bold** ==x=={.Green} tail');
  });

  it('the Lezer attribute is recognised up to 253 characters of name (a 256 window minus `{.` and `}`)', () => {
    const attrNames = (name: string): string[] => {
      const names: string[] = [];
      md.parse(`==x=={.${name}}`).iterate({ enter: (n) => void names.push(n.name) });
      return names.filter((n) => n === 'HighlightAttr');
    };
    expect(attrNames('a'.repeat(253))).toHaveLength(1);
    expect(attrNames('a'.repeat(254))).toHaveLength(0);
  });
});
