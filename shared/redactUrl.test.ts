import { describe, expect, it } from 'vitest';
import { hasUrlUserinfo, redactUrlUserinfo } from './redactUrl';

describe('redactUrlUserinfo', () => {
  it('drops user and password from http(s) URLs', () => {
    expect(redactUrlUserinfo('https://user:s3cret@github.com/acme/wiki.git')).toBe('https://github.com/acme/wiki.git');
    expect(redactUrlUserinfo('http://token@host:8080/x')).toBe('http://host:8080/x');
    expect(redactUrlUserinfo('https://u:p@ss@host/x.git')).toBe('https://host/x.git');
  });

  it('cleans URLs inside a message, keeps the rest', () => {
    expect(redactUrlUserinfo("fatal: unable to access 'https://a:b@host/r.git/': 404")).toBe("fatal: unable to access 'https://host/r.git/': 404");
    expect(redactUrlUserinfo('git clone https://a:b@h/x.git /tmp/d https://c@h2/y')).toBe('git clone https://h/x.git /tmp/d https://h2/y');
  });

  it('keeps a plain URL, an ssh login and scp-like forms', () => {
    expect(redactUrlUserinfo('https://github.com/acme/wiki.git')).toBe('https://github.com/acme/wiki.git');
    expect(redactUrlUserinfo('ssh://git@github.com/acme/wiki.git')).toBe('ssh://git@github.com/acme/wiki.git');
    expect(redactUrlUserinfo('git@github.com:acme/wiki.git')).toBe('git@github.com:acme/wiki.git');
    expect(redactUrlUserinfo('https://host/path/with@at')).toBe('https://host/path/with@at');
    expect(redactUrlUserinfo('ssh://git:pw@host/x.git')).toBe('ssh://host/x.git');
  });

  it('no character git accepts in a password, and no extra slash, hides the credentials', () => {
    for (const url of [
      "https://user:pa'ss@host/x.git",
      'https://user:pa"ss@host/x.git',
      "ssh://git:pa'ss@host/x.git",
      'https://user:pa\u00a0ss@host/x.git',
      'https:///user:pass@host/x.git',
      'https:///token@host/x.git',
    ]) {
      expect(hasUrlUserinfo(url), url).toBe(true);
      expect(redactUrlUserinfo(url), url).toMatch(/^(https|ssh):\/\/\/?host\/x\.git$/);
    }
    expect(redactUrlUserinfo("fatal: unable to access 'https://a:b'c@host/r.git/': 404")).toBe("fatal: unable to access 'https://host/r.git/': 404");
  });

  it('a long address is checked in linear time', () => {
    const started = performance.now();
    // This took several seconds, and the time grew with the square of the length.
    expect(hasUrlUserinfo(`https://host/${'a.'.repeat(75_000)}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('passes null and empty through', () => {
    expect(redactUrlUserinfo(null)).toBeNull();
    expect(redactUrlUserinfo('')).toBe('');
  });

  it('hasUrlUserinfo flags only URLs with credentials', () => {
    expect(hasUrlUserinfo('https://user:pass@host/x.git')).toBe(true);
    expect(hasUrlUserinfo(' https://token@host/x.git ')).toBe(true);
    expect(hasUrlUserinfo('https://host/x.git')).toBe(false);
    expect(hasUrlUserinfo('ssh://git@host/x.git')).toBe(false);
    expect(hasUrlUserinfo('git@host:x.git')).toBe(false);
  });
});
