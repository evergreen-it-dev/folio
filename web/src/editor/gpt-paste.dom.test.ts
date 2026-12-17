// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { convertClipboardHtml } from './html-paste';

const S = 'style="--tw-border-spacing-x:0;color:rgb(13,13,13);font-family:Inter,sans-serif;font-weight:400;orphans:2;background-color:rgb(255,255,255);-webkit-text-stroke-width:0px"';

const GPT_HTML = `<meta charset='utf-8'><h3 data-start="0" data-end="22" ${S}>Quick comparison</h3>
<p data-start="23" data-end="60" ${S}>Here is a <strong data-start="31" data-end="40">short</strong> summary of the options.</p>
<ul data-start="61" data-end="200" ${S}>
<li data-start="61" data-end="100"><p data-start="63" data-end="100">First item with <code>inline code</code></p></li>
<li data-start="101" data-end="150"><p data-start="103" data-end="120">Second item</p>
<ul data-start="121" data-end="150"><li data-start="123" data-end="150"><p data-start="125" data-end="150">Nested item one</p></li>
<li data-start="151" data-end="170"><p data-start="153" data-end="170">Nested item two</p></li></ul></li>
<li data-start="171" data-end="200"><p data-start="173" data-end="200">Third item</p></li>
</ul>
<ol data-start="201" data-end="300" ${S}>
<li data-start="201" data-end="230"><p data-start="203" data-end="230"><strong>Step one:</strong> do the first thing.</p></li>
<li data-start="231" data-end="260"><p data-start="233" data-end="260"><strong>Step two:</strong> do the second thing (e.g. 3.5 - 2).</p></li>
</ol>
<hr data-start="301" data-end="304" ${S}>
<p data-start="305" data-end="340" ${S}>Line one<br>Line two after break</p>
<pre class="overflow-visible!" data-start="341" data-end="400"><div class="contain-inline-size rounded-2xl corner-superellipse/1.1 relative bg-token-sidebar-surface-primary"><div class="flex items-center text-token-text-secondary px-4 py-2 text-xs font-sans justify-between h-9 bg-token-sidebar-surface-primary select-none rounded-t-2xl">python</div><div class="sticky top-9"><div class="absolute end-0 bottom-0 flex h-9 items-center pe-2"><div class="bg-token-bg-elevated-secondary text-token-text-secondary flex items-center gap-4 rounded-sm px-2 font-sans text-xs"><button class="flex gap-1 items-center select-none py-1" aria-label="Copy"><svg width="20" height="20"><path d="M1 1"/></svg>Copy code</button></div></div></div><div class="overflow-y-auto p-4" dir="ltr"><code class="whitespace-pre! language-python"><span><span class="hljs-keyword">def</span> <span class="hljs-title function_">add</span>(<span class="hljs-params">a, b</span>):
    <span class="hljs-keyword">return</span> a + b

<span class="hljs-built_in">print</span>(add(<span class="hljs-number">1</span>, <span class="hljs-number">2</span>))
</span></code></div></div></pre>
<div class="overflow-x-auto w-fit" data-start="401" data-end="500"><table data-start="401" data-end="500" class="w-fit min-w-(--thread-content-width)"><thead data-start="401" data-end="420"><tr data-start="401" data-end="420"><th data-start="401" data-end="410" class="">Name</th><th data-start="410" data-end="420" class="">Value</th></tr></thead><tbody data-start="420" data-end="500"><tr data-start="420" data-end="440"><td data-start="420" data-end="430">alpha</td><td data-start="430" data-end="440">1</td></tr><tr><td><strong>beta</strong></td><td>2 | 3</td></tr></tbody></table></div>
<p data-start="501" data-end="540" ${S}>Math: <span class="katex"><span class="katex-mathml"><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><mrow><msup><mi>x</mi><mn>2</mn></msup></mrow><annotation encoding="application/x-tex">x^2</annotation></semantics></math></span><span class="katex-html" aria-hidden="true"><span class="base"><span class="mord"><span class="mord mathnormal">x</span><span class="msupsub"><span class="vlist-t"><span class="vlist-r"><span class="vlist"><span class="mord">2</span></span></span></span></span></span></span></span></span> done.</p>
<blockquote data-start="541" data-end="580" ${S}><p data-start="543" data-end="580">A quoted line.</p></blockquote>
<p data-start="581" data-end="600" ${S}>Final paragraph, 1. not a list - and * not a bullet.</p>`;

const md = (html: string) => convertClipboardHtml(html)!.markdown;

describe('ChatGPT selection paste', () => {
  const out = md(GPT_HTML);

  it('writes tight lists with a two-column marker and no blank lines inside', () => {
    expect(out).toContain(
      '- First item with `inline code`\n- Second item\n  - Nested item one\n  - Nested item two\n- Third item',
    );
    expect(out).toContain('1. **Step one:** do the first thing.\n2. **Step two:**');
  });

  it('keeps headings, rules, quotes and tables as ordinary markdown', () => {
    expect(out.startsWith('### Quick comparison\n\nHere is a **short** summary')).toBe(true);
    expect(out).toContain('\n\n---\n\n');
    expect(out).toContain('> A quoted line.');
    expect(out).toContain('| Name | Value |\n| --- | --- |\n| alpha | 1 |\n| **beta** | 2 \\| 3 |');
  });

  it('fences code with its language and drops the label and button text', () => {
    expect(out).toContain('```python\ndef add(a, b):\n    return a + b\n\nprint(add(1, 2))\n```');
    expect(out).not.toMatch(/Copy code/);
    expect(out).not.toMatch(/^python$/m);
  });

  it('turns KaTeX into $...$ and a <br> into a plain line break', () => {
    expect(out).toContain('Math: $x^2$ done.');
    expect(out).toContain('Line one\nLine two after break');
  });

  it('escapes only what would change meaning', () => {
    expect(out).toContain('Final paragraph, 1. not a list - and * not a bullet.');
    expect(md('<p>snake_case_name and 2 * 3, a-b, v1.2</p>')).toBe('snake_case_name and 2 * 3, a-b, v1.2');
    expect(md('<p>1. not a list</p>')).toBe('1\\. not a list');
    expect(md('<p>- not a bullet</p>')).toBe('\\- not a bullet');
    expect(md('<p>a *b* c</p>')).toBe('a \\*b\\* c');
  });

  it('has no triple blank lines and no edge whitespace', () => {
    expect(out).not.toMatch(/\n{3,}/);
    expect(out).toBe(out.trim());
  });
});

describe('ChatGPT bold and numbered-list shapes', () => {
  it('collapses stacked bold wrappers into one pair', () => {
    const html =
      '<p><strong><b style="font-weight:700"><span style="font-weight:700">We do one process of 3-4 meetings.</span></b></strong></p>' +
      '<p><strong>We first agree</strong><strong> which data to collect, </strong><b>then analyse.</b></p>';
    const out = md(html);
    expect(out).toBe('**We do one process of 3-4 meetings.**\n\n**We first agree which data to collect, then analyse.**');
    expect(out).not.toContain('****');
  });

  it('keeps ordered numbering sequential, tight, title then continuation line', () => {
    const html =
      '<ol><li><p><strong>Fix the baseline</strong><br>Period, metrics, facts.</p></li>' +
      '<li><p><strong>Analyse results</strong><br>What produced results.</p></li>' +
      '<li><p><strong>Decide</strong><br>Pick actions.</p></li></ol>';
    expect(md(html)).toBe(
      '1. **Fix the baseline**\n   Period, metrics, facts.\n2. **Analyse results**\n   What produced results.\n3. **Decide**\n   Pick actions.',
    );
  });

  it('honours the start attribute of a split list', () => {
    expect(md('<ol start="3"><li><p>third</p></li><li><p>fourth</p></li></ol>')).toBe('3. third\n4. fourth');
  });

  it('keeps multi-paragraph items together without extra blank lines between items', () => {
    const out = md('<ul><li><p>one</p><p>more</p></li><li><p>two</p></li></ul>');
    expect(out).toBe('- one\n\n  more\n- two');
  });
});
