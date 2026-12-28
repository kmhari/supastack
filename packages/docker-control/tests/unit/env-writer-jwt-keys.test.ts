/**
 * JWT_KEYS and JWT_JWKS carry compact JSON. They, and only they, may contain
 * `"`; every other character Compose reads as structure stays refused.
 */
import { describe, expect, test } from 'vitest';
import { parseEnvFile, renderEnvFile, updateEnvFile } from '../../src/env-writer.js';

const KEYS = '[{"kty":"EC","crv":"P-256","x":"ab-_","d":"cd","key_ops":["sign","verify"]}]';
const JWKS = '{"keys":[{"kty":"oct","k":"ZXhhbXBsZQ","alg":"HS256"}]}';
const BASE = 'JWT_SECRET=abc\nJWT_KEYS=\nJWT_JWKS=\n';

describe('JWT_KEYS / JWT_JWKS — compact JSON accepted', () => {
  test('updateEnvFile writes both unquoted and they parse back byte for byte', () => {
    const out = updateEnvFile(BASE, { JWT_KEYS: KEYS, JWT_JWKS: JWKS }, 'generated');
    const env = Object.fromEntries(parseEnvFile(out).map((e) => [e.name, e.value]));
    expect(env).toEqual({ JWT_SECRET: 'abc', JWT_KEYS: KEYS, JWT_JWKS: JWKS });
    expect(out).toContain(`JWT_KEYS=${KEYS}\n`);
  });

  test('renderEnvFile accepts them too, and the empty value', () => {
    const out = renderEnvFile({ generated: { JWT_KEYS: KEYS, JWT_JWKS: '' }, operator: {} });
    expect(out).toBe(`JWT_JWKS=\nJWT_KEYS=${KEYS}\n`);
  });

  test('writing empty strings restores the legacy-only render', () => {
    const withKeys = updateEnvFile(BASE, { JWT_KEYS: KEYS, JWT_JWKS: JWKS }, 'generated');
    expect(updateEnvFile(withKeys, { JWT_KEYS: '', JWT_JWKS: '' }, 'generated')).toBe(BASE);
  });
});

describe('JWT_KEYS / JWT_JWKS — refused', () => {
  test.each([
    ['a dollar', '{"keys":["$X"]}'],
    ['a space', '{"keys": []}'],
    ['a line break', '{"keys":\n[]}'],
    ['a tab', '{"keys":\t[]}'],
    ['a hash', '{"keys":["#a"]}'],
    ['a backslash', '{"keys":["\\u0041"]}'],
    ['a backtick', '{"keys":["`"]}'],
    ['a single quote', '{"keys":["\'"]}'],
    ['non-JSON', '{"keys":['],
  ])('%s', (_name, value) => {
    expect(() => updateEnvFile(BASE, { JWT_JWKS: value }, 'generated')).toThrow(/JWT_JWKS/);
    expect(() => updateEnvFile(BASE, { JWT_KEYS: value }, 'generated')).toThrow(/JWT_KEYS/);
  });

  test('the error never echoes the value', () => {
    const secret = '{"keys":[{"k":"TOP-SECRET-BITS"}], "x":1}';
    let message = '';
    try {
      updateEnvFile(BASE, { JWT_KEYS: secret }, 'generated');
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/JWT_KEYS/);
    expect(message).not.toContain('TOP-SECRET-BITS');
  });

  test.each(['JWT_SECRET', 'ANON_KEY', 'JWT_KEYS_EXTRA', 'GOTRUE_JWT_KEYS'])(
    'a double quote is still refused for %s',
    (name) => {
      expect(() => updateEnvFile(BASE, { [name]: '{"keys":[]}' }, 'generated')).toThrow();
      expect(() => renderEnvFile({ generated: {}, operator: { [name]: '"x"' } })).toThrow();
    },
  );
});
