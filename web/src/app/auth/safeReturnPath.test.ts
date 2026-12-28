// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { safeReturnPath } from './LoginScreen';

describe('safeReturnPath', () => {
  it('keeps a same-origin path with query and hash', () => {
    expect(safeReturnPath('/share/t1?as=guest#h')).toBe('/share/t1?as=guest#h');
  });

  it.each([
    ['//evil.example/x'],
    ['/\t/evil.example'],
    ['/\n/evil.example'],
    ['/\\evil.example'],
    ['https://evil.example/'],
    ['javascript:alert(1)'],
    ['/login'],
    ['/api/me'],
    [''],
    [null],
  ])('rejects %j', (value) => {
    expect(safeReturnPath(value)).toBeUndefined();
  });

  // Of this origin when parsed, but the path that is left starts with two slashes: location.replace() reads a host there.
  it.each([
    ['/.//evil.example/x'],
    ['/s/..//evil.example/x'],
    ['/%2e//evil.example/x'],
    ['/s/%2E%2e//evil.example/x'],
    ['/.\\/evil.example/x'],
    ['/.\\\\evil.example/x'],
    ['/\t.//evil.example/x'],
    ['/.\n//evil.example/x'],
    ['/..///evil.example/x'],
  ])('rejects %j, which would open another host', (value) => {
    expect(safeReturnPath(value)).toBeUndefined();
  });

  it.each([['/%2f/evil.example'], ['/%5cevil.example'], ['/s//evil.example'], ['/s/eng?next=//evil.example']])('keeps %j, which stays on this origin', (value) => {
    expect(safeReturnPath(value)).toBe(value);
    expect(new URL(value, window.location.origin).origin).toBe(window.location.origin);
  });
});
