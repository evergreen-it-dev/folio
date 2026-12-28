import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import type { PageIndexEntry } from '../storage.js';
import { renderDocx } from './docx.js';
import { markdownToHtml } from './print.js';

describe('export of a colour named like an inherited property', () => {
  const page = (colour: string) => `State :status[Done]{color=${colour}} and ==words=={.${colour}} here.`;

  it.each([['constructor', 'unknown'], ['__proto__', '__unknown__']])('is an unknown colour in PDF and DOCX: %s', async (colour, control) => {
    const documentXml = async (markdown: string) => {
      const file = await renderDocx({ markdown, entry: { space: 'eng', title: 'Page' } as PageIndexEntry, baseUrl: 'https://folio.example.com', mayReadFile: async () => false });
      return (await JSZip.loadAsync(file)).file('word/document.xml')!.async('string');
    };
    const anyName = (text: string) => text.replaceAll(/unknown|proto/g, 'NAME');
    expect(anyName(await markdownToHtml(page(colour)))).toBe(anyName(await markdownToHtml(page(control))));
    expect(anyName(await documentXml(page(colour)))).toBe(anyName(await documentXml(page(control))));
  });
});
