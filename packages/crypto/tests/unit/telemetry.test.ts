import { describe, expect, test } from 'vitest';
import { telemetryCredentials } from '../../src/telemetry.js';

const REF = 'abcdefghijklmnopqrst';

describe('telemetryCredentials', () => {
  test('happy: same input gives the same logins, named after the project', () => {
    const a = telemetryCredentials('secret', REF);
    expect(a).toEqual(telemetryCredentials('secret', REF));
    expect(a.database).toBe(`p_${REF}`);
    expect(a.writer.user).toBe(`p_${REF}_w`);
    expect(a.reader.user).toBe(`p_${REF}_r`);
    expect(a.writer.password).toMatch(/^[0-9a-f]{64}$/);
  });

  test('happy: reader, writer, another project and another secret all differ', () => {
    const a = telemetryCredentials('secret', REF);
    const passwords = new Set([
      a.writer.password,
      a.reader.password,
      telemetryCredentials('secret', 'zzzzzzzzzzzzzzzzzzzz').reader.password,
      telemetryCredentials('other', REF).reader.password,
    ]);
    expect(passwords.size).toBe(4);
  });

  test('sad: a ref that is not a plain identifier, or an empty secret, is refused', () => {
    for (const ref of ['', 'a b', 'x;DROP', 'p.q', "a'b", 'UPPER', 'a-b']) {
      expect(() => telemetryCredentials('secret', ref), ref).toThrow(/bad project ref/);
    }
    expect(() => telemetryCredentials('', REF)).toThrow(/empty secret/);
  });
});
