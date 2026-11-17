import { describe, it, expect } from 'vitest';
import { hasSecretTriplet } from './secret-crypto.js';

describe('hasSecretTriplet', () => {
  it('accepts a complete triplet of non-empty strings', () => {
    expect(hasSecretTriplet({ c: 'x', i: 'y', t: 'z' })).toBe(true);
  });

  it('rejects a triplet with an empty-string part', () => {
    expect(hasSecretTriplet({ c: 'x', i: '', t: 'z' })).toBe(false);
    expect(hasSecretTriplet({ c: '', i: 'y', t: 'z' })).toBe(false);
    expect(hasSecretTriplet({ c: 'x', i: 'y', t: '' })).toBe(false);
  });

  // A truthy non-string part is not a ciphertext: the old lenient truthy check accepted it and
  // then handed garbage to the AES decoder, which surfaced as a confusing decrypt failure.
  it('rejects a truthy non-string part', () => {
    expect(hasSecretTriplet({ c: 1, i: 2, t: 3 })).toBe(false);
    expect(hasSecretTriplet({ c: 'x', i: 'y', t: true })).toBe(false);
  });

  it('rejects null and undefined', () => {
    expect(hasSecretTriplet(null)).toBe(false);
    expect(hasSecretTriplet(undefined)).toBe(false);
  });

  it('rejects a non-object value', () => {
    expect(hasSecretTriplet('pending')).toBe(false);
    expect(hasSecretTriplet(42)).toBe(false);
  });
});
