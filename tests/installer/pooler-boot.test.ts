import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/**
 * Two things a fresh install needs before the pooler accepts one connection,
 * both found on a real host where every pooled connection was dropped:
 *
 *   1. Supavisor's image only starts the server. Its own migrations must run
 *      first or `_supavisor.tenants` / `_supavisor.users` never exist.
 *   2. Supavisor uses VAULT_ENC_KEY itself as the AES-256-GCM key, so it must
 *      be exactly 32 bytes. `openssl rand -hex 32` is 64 and every tenant
 *      registration fails with "invalid key size".
 */
const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(here, '../..', rel), 'utf8');

const vaultKeyCommand = () => {
  const line = read('install.sh').match(/^ensure_env SUPAVISOR_VAULT_ENC_KEY\s+"\$\((.+)\)"$/m);
  if (!line) throw new Error('SUPAVISOR_VAULT_ENC_KEY line not found in install.sh');
  return line[1];
};

describe('pooler boot on a fresh install', () => {
  it('happy: the supavisor service runs its migrations before the server', () => {
    const service = read('infra/docker-compose.yml').split(/\n {2}supavisor:\n/)[1] ?? '';
    const command = service.split(/\n {2}\w[\w-]*:\n/)[0].match(/^\s+command:.*$/m)?.[0] ?? '';
    expect(command).toMatch(/\/app\/bin\/migrate && \/app\/bin\/server/);
  });

  it('happy: the installer generates a 32-byte vault key', () => {
    const key = execFileSync('sh', ['-c', vaultKeyCommand()], { encoding: 'utf8' }).trim();
    expect(Buffer.byteLength(key)).toBe(32);
  });

  it('sad: the old 64-character recipe is not what the installer uses', () => {
    expect(vaultKeyCommand()).not.toMatch(/rand -hex 32/);
  });
});
