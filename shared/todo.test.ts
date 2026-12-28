import { describe, expect, it } from 'vitest';
import { isBareAddressText } from './todo';

describe('isBareAddressText', () => {
  it('knows URLs and e-mail addresses that are the whole text', () => {
    for (const text of ['https://example.com/TODO', 'WWW.example.com', 'ftp://', 'TODO@example.com', '@a@b.c', 'a@b@c.d', 'a@..b', 'a@b..']) {
      expect(isBareAddressText(text), text).toBe(true);
    }
  });

  it('leaves everything else to the prose', () => {
    for (const text of ['', 'TODO', '@b.c', 'a@.b', 'a@b.', 'a@b', 'a.b@c', 'see https://example.com', 'https://example.com now', 'a@b.c d', 'a@b.c\n']) {
      expect(isBareAddressText(text), text).toBe(false);
    }
  });
});
