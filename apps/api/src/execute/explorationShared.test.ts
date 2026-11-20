import { describe, it, expect } from 'vitest';
import { resolveEnvStartUrl } from './explorationShared.js';

describe('resolveEnvStartUrl', () => {
  const ORIGIN = 'https://192.168.2.99:28080';

  it('no/blank loginUrl → the bare origin', () => {
    expect(resolveEnvStartUrl(ORIGIN, null)).toBe(ORIGIN);
    expect(resolveEnvStartUrl(ORIGIN, undefined)).toBe(ORIGIN);
    expect(resolveEnvStartUrl(ORIGIN, '   ')).toBe(ORIGIN);
  });

  it('bare path loginUrl → origin + path', () => {
    expect(resolveEnvStartUrl(ORIGIN, '/system/login.view')).toBe('https://192.168.2.99:28080/system/login.view');
  });

  it('path without a leading slash resolves against the origin root', () => {
    expect(resolveEnvStartUrl(ORIGIN, 'system/login.view')).toBe('https://192.168.2.99:28080/system/login.view');
  });

  it('query on the path is preserved', () => {
    expect(resolveEnvStartUrl(ORIGIN, '/login?next=%2Fhome')).toBe('https://192.168.2.99:28080/login?next=%2Fhome');
  });

  it('same-origin absolute loginUrl is used as-is', () => {
    expect(resolveEnvStartUrl(ORIGIN, 'https://192.168.2.99:28080/system/login.view')).toBe(
      'https://192.168.2.99:28080/system/login.view',
    );
  });

  it('cross-origin loginUrl is ignored → bare origin (whitelist stays the app origin)', () => {
    expect(resolveEnvStartUrl(ORIGIN, 'https://sso.example.com/login')).toBe(ORIGIN);
    // different scheme = different origin
    expect(resolveEnvStartUrl(ORIGIN, 'http://192.168.2.99:28080/system/login.view')).toBe(ORIGIN);
  });

  it('non-http scheme / unparseable loginUrl → bare origin', () => {
    expect(resolveEnvStartUrl(ORIGIN, 'javascript:alert(1)')).toBe(ORIGIN);
    expect(resolveEnvStartUrl(ORIGIN, 'https://[')).toBe(ORIGIN);
  });

  it('no baseUrl → null (the caller surfaces the missing-env error)', () => {
    expect(resolveEnvStartUrl(null, '/system/login.view')).toBeNull();
  });
});
