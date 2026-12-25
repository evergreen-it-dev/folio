import { describe, expect, it } from 'vitest';
import { fileReferences, offerButton, offerText } from './file-grants';

describe('the references of a paste that can mean a file of the space', () => {
  it('finds images, links, HTML sources, /files URLs and wikilinks to files', () => {
    expect(fileReferences('![a](../assets/a-k3fx.png) [doc](files/report.pdf) <img src="/files/s/assets/b.png"> ![c](<my pic (1).png>) ![[photo.jpg|200]] [[plan.pdf]]')).toEqual([
      '../assets/a-k3fx.png',
      'files/report.pdf',
      '/files/s/assets/b.png',
      'my pic (1).png',
      '![[photo.jpg|200]]',
      '[[plan.pdf]]',
    ]);
  });

  it('leaves out other sites, anchors, notes and folders', () => {
    expect(fileReferences('[a](https://x.test/a.png) [b](//x.test/b.png) [c](#part) [d](other.md) [e](folder/) ![f](data:image/png;base64,AAAA) [[Some note]] plain text')).toEqual([]);
  });
});

describe('what the panel says before showing a file to more people', () => {
  const file = (audience: 'space' | 'page' | 'public', name = 'plan.png') => ({ path: `assets/${name}`, audience });
  it('names the file, and says it goes to the repository only where it does', () => {
    expect(offerText({ files: [file('space')], git: true })).toBe('plan.png is from a restricted page. Others see no picture here. The file will also be stored in the repository.');
    expect(offerText({ files: [file('space')], git: false })).toBe('plan.png is from a restricted page. Others see no picture here.');
    expect(offerText({ files: [file('page')], git: true })).toBe('plan.png is from a restricted page. Others see no picture here.');
    expect(offerText({ files: [file('space'), file('space', 'b.png')], git: false })).toBe('plan.png, b.png are from restricted pages. Others see no pictures here.');
  });
  it('the button says who will see it', () => {
    expect(offerButton({ files: [file('space')], git: false })).toBe('Show to everyone in this space');
    expect(offerButton({ files: [file('page')], git: false })).toBe('Show to everyone who reads this page');
    expect(offerButton({ files: [file('public')], git: false })).toBe('Show to everyone, including the public site');
  });
});
