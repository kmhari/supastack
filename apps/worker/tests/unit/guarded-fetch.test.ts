import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BlockedAddressError,
  guardedPost,
  isBlockedAddress,
} from '../../src/services/guarded-fetch.js';

describe('isBlockedAddress', () => {
  it('sad: loopback, private, link-local, docker, CGNAT and metadata addresses are blocked', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '172.18.0.5',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::',
      'fe80::1',
      'fd00::1',
      '::ffff:10.0.0.1',
      '::ffff:127.0.0.1',
    ]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
  });

  it('happy: public addresses are allowed', () => {
    for (const address of ['1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) {
      expect(isBlockedAddress(address), address).toBe(false);
    }
  });
});

describe('guardedPost', () => {
  let server: Server;
  let port: number;
  let hits = 0;
  beforeAll(async () => {
    server = createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { 'x-receiver': 'ok' }).end('x'.repeat(10_000));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => void server.close());

  const post = (url: string, resolve?: (host: string) => Promise<any>) =>
    guardedPost(url, { headers: {}, body: '{}' }, { resolve, timeoutMs: 2000 });
  it('sad: an IP literal for a private address never connects, in any spelling', async () => {
    for (const host of ['127.0.0.1', '[::1]', '2130706433', '0x7f.1', '[::ffff:127.0.0.1]']) {
      await expect(post(`http://${host}:${port}/`), host).rejects.toBeInstanceOf(
        BlockedAddressError,
      );
    }
    expect(hits).toBe(0);
  });

  it('sad: a name that resolves to a private address never connects', async () => {
    await expect(post(`http://localhost:${port}/`)).rejects.toBeInstanceOf(BlockedAddressError);
    const internal = async () => [{ address: '172.18.0.2', family: 4 }];
    await expect(post(`http://api:${port}/`, internal)).rejects.toMatchObject({
      code: 'endpoint_url_blocked',
    });
    expect(hits).toBe(0);
  });

  it('sad: one private address among public ones blocks the name', async () => {
    const mixed = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.7', family: 4 },
    ];
    await expect(post(`http://mixed.example:${port}/`, mixed)).rejects.toBeInstanceOf(
      BlockedAddressError,
    );
    expect(hits).toBe(0);
  });

  it('sad: a name that does not resolve fails without a request', async () => {
    const none = async () => [];
    await expect(post(`http://nothing.example:${port}/`, none)).rejects.toBeInstanceOf(
      BlockedAddressError,
    );
  });
});
