/**
 * A new project's gateway key at provision: the two internal JWTs and the key
 * sets that trust its public half, rendered through the env writer.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, test } from 'vitest';
import { mintGatewayKeys } from '@supastack/crypto';
import {
  gatewayEnv,
  renderInstanceEnv,
  type ComposeTemplateInputs,
} from '../../src/compose-template.js';
import { parseEnvBack } from '../helpers/env-assert.js';

const REF = 'abcdefghij0123456789';
const SECRET = 'AAAA1111BBBB2222CCCC3333DDDD4444';
const gateway = mintGatewayKeys();
let templateDir: string;

beforeAll(async () => {
  templateDir = await mkdtemp(path.join(tmpdir(), 'compose-gw-'));
  await writeFile(path.join(templateDir, '.env.example'), 'JWT_SECRET=x\nJWT_KEYS=\nJWT_JWKS=\n');
});

const inputs = (gw?: typeof gateway): ComposeTemplateInputs => ({
  ref: REF,
  name: 'test',
  apex: 'supastack.example.com',
  ports: { kong: 1, studio: 2, postgres: 3, pooler: 4, analytics: 5, dbDirect: 6 },
  secrets: {
    jwtSecret: SECRET,
    anonKey: 'a.b.c',
    serviceRoleKey: 'd.e.f',
    postgresPassword: 'p',
    dashboardPassword: 'p',
    secretKeyBase: 'p',
    vaultEncKey: 'p',
    logflarePublicAccessToken: 'p',
    logflarePrivateAccessToken: 'p',
    pgMetaCryptoKey: 'p',
    s3ProtocolAccessKeyId: 'p',
    s3ProtocolAccessKeySecret: 'p',
    minioRootPassword: 'p',
    ...(gw ? { gateway: gw } : {}),
  },
  config: { enableSignup: true, jwtExpirySec: 3600 },
  telemetry: { endpoint: 'http://store:8123', database: 'p_x', user: 'p_x_w', password: 'pw' },
  templateDir,
  outDir: '/tmp/unused',
});

describe('provisioning with a gateway key', () => {
  test('renders the four values, and they survive the env writer byte for byte', async () => {
    const { map } = parseEnvBack(await renderInstanceEnv(inputs(gateway)));
    expect(map.ANON_KEY_ASYMMETRIC).toBe(gateway.anonKey);
    expect(map.SERVICE_ROLE_KEY_ASYMMETRIC).toBe(gateway.serviceRoleKey);
    const oct = { kty: 'oct', k: Buffer.from(SECRET).toString('base64url'), alg: 'HS256' };
    const pub = { ...gateway.publicJwk, key_ops: ['verify'] };
    expect(JSON.parse(map.JWT_KEYS!)).toEqual([{ ...oct, key_ops: ['sign', 'verify'] }, pub]);
    expect(JSON.parse(map.JWT_JWKS!)).toEqual({ keys: [oct, pub] });
    expect(map.SUPABASE_PUBLISHABLE_KEY).toBe('');
    expect(map.SUPABASE_SECRET_KEY).toBe('');
  });

  test('without a gateway key all four stay empty (older projects)', async () => {
    const { map } = parseEnvBack(await renderInstanceEnv(inputs()));
    for (const k of [
      'ANON_KEY_ASYMMETRIC',
      'SERVICE_ROLE_KEY_ASYMMETRIC',
      'JWT_KEYS',
      'JWT_JWKS',
    ]) {
      expect(map[k]).toBe('');
    }
  });

  test('sad: a malformed gateway key fails the render, before anything is written', async () => {
    const bad = { ...gateway, publicJwk: { kty: 'oct', k: 'eA' } };
    expect(() => gatewayEnv(REF, { jwtSecret: SECRET, gateway: bad })).toThrow(/gateway key/);
    await expect(renderInstanceEnv(inputs(bad))).rejects.toThrow(/gateway key/);
  });

  test('sad: an internal JWT the env writer would refuse is refused', async () => {
    await expect(renderInstanceEnv(inputs({ ...gateway, anonKey: 'a.b.c$X' }))).rejects.toThrow(
      /ANON_KEY_ASYMMETRIC/,
    );
  });
});
