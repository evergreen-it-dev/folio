// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FLAG_DEFAULTS, flag, setFlag } from './flags';

afterEach(() => {
  vi.unstubAllEnvs();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('client flags', () => {
  it('uses the default written in code when nothing overrides it', () => {
    expect(FLAG_DEFAULTS.tableLiveWrite).toBe(true);
    expect(flag('tableLiveWrite')).toBe(true);
  });

  it('is turned on and off through local storage, read on every call', () => {
    localStorage.setItem('folio:flag:tableLiveWrite', '1');
    expect(flag('tableLiveWrite')).toBe(true);
    localStorage.setItem('folio:flag:tableLiveWrite', '0');
    expect(flag('tableLiveWrite')).toBe(false);
    localStorage.setItem('folio:flag:tableLiveWrite', 'true');
    expect(flag('tableLiveWrite')).toBe(true);
  });

  it('the address wins over storage in a development build', () => {
    vi.stubEnv('DEV', true);
    localStorage.setItem('folio:flag:tableLiveWrite', '0');
    window.history.replaceState(null, '', '/?flag.tableLiveWrite=1');
    expect(flag('tableLiveWrite')).toBe(true);
    window.history.replaceState(null, '', '/?flag.tableLiveWrite=off');
    localStorage.setItem('folio:flag:tableLiveWrite', '1');
    expect(flag('tableLiveWrite')).toBe(false);
  });

  it('the address does nothing in a production build; storage still works', () => {
    vi.stubEnv('DEV', false);
    window.history.replaceState(null, '', '/?flag.tableLiveWrite=0');
    expect(flag('tableLiveWrite')).toBe(true);
    localStorage.setItem('folio:flag:tableLiveWrite', '0');
    window.history.replaceState(null, '', '/?flag.tableLiveWrite=1');
    expect(flag('tableLiveWrite')).toBe(false);
  });

  it('a bare ?flag.x with no value changes nothing (the default stays)', () => {
    vi.stubEnv('DEV', true);
    window.history.replaceState(null, '', '/?flag.tableLiveWrite');
    expect(flag('tableLiveWrite')).toBe(true);
    localStorage.setItem('folio:flag:tableLiveWrite', '0');
    expect(flag('tableLiveWrite')).toBe(false);
  });

  it('a value it cannot read means the default', () => {
    localStorage.setItem('folio:flag:tableLiveWrite', 'maybe');
    expect(flag('tableLiveWrite')).toBe(true);
  });

  it('setFlag keeps a value and null goes back to the default', () => {
    setFlag('tableLiveWrite', false);
    expect(flag('tableLiveWrite')).toBe(false);
    setFlag('tableLiveWrite', null);
    expect(localStorage.getItem('folio:flag:tableLiveWrite')).toBeNull();
    expect(flag('tableLiveWrite')).toBe(true);
  });
});
