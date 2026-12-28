import { describe, expect, it } from 'vitest';
import { appShellFramingCsp } from './appFraming.js';

describe('appShellFramingCsp', () => {
  it('limits framing of the authenticated app to itself and Teams / Microsoft 365', () => {
    for (const p of ['/', '/s/space/p/01ABC', '/teams/tab', '/settings']) {
      const csp = appShellFramingCsp(p, undefined);
      expect(csp, p).toMatch(/^frame-ancestors 'self' https:\/\/teams\.microsoft\.com /);
      expect(csp).not.toContain('*.evil');
    }
  });

  it('leaves public sites and share links alone', () => {
    expect(appShellFramingCsp('/public/docs', undefined)).toBeUndefined();
    expect(appShellFramingCsp('/public', undefined)).toBeUndefined();
    expect(appShellFramingCsp('/share/abc/p/x', undefined)).toBeUndefined();
    expect(appShellFramingCsp('/', { slug: 'docs', name: 'Docs', hostMode: true })).toBeUndefined();
  });

  it('keeps the policy at /share without a token, which the client opens as the signed-in app', () => {
    expect(appShellFramingCsp('/share', undefined)).toBeDefined();
    expect(appShellFramingCsp('/share/', undefined)).toBeDefined();
    expect(appShellFramingCsp('/share//x', undefined)).toBeDefined();
  });

  it('does not treat lookalike prefixes as exempt', () => {
    expect(appShellFramingCsp('/publication', undefined)).toBeDefined();
    expect(appShellFramingCsp('/sharex', undefined)).toBeDefined();
  });
});
