/**
 * POST to a user-supplied URL without letting it reach this host, the docker
 * networks or any other private address. The worker sits on the control-plane
 * network and the response is shown to the user, so a hole here would be a
 * read channel into the platform.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { Agent, fetch } from 'undici';

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 127], // :: and ::1
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
  ['64:ff9b::', 96],
] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

/** IPv4-mapped IPv6 addresses are checked against the IPv4 rules. */
export const isBlockedAddress = (address: string): boolean =>
  blocked.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');

export class BlockedAddressError extends Error {
  readonly code = 'endpoint_url_blocked';
  constructor(host: string) {
    super(`${host} is not a public address`);
  }
}

type Resolve = (host: string) => Promise<LookupAddress[]>;
const systemResolve: Resolve = (host) =>
  new Promise((resolve, reject) =>
    dnsLookup(host, { all: true }, (err, addresses) => (err ? reject(err) : resolve(addresses))),
  );

export interface GuardedResponse {
  status: number;
  headers: Record<string, string>;
  /** First `maxBody` bytes. */
  body: string;
}

export async function guardedPost(
  url: string,
  init: { headers: Record<string, string>; body: string },
  opts: { resolve?: Resolve; timeoutMs?: number; maxBody?: number } = {},
): Promise<GuardedResponse> {
  const resolve = opts.resolve ?? systemResolve;
  const maxBody = opts.maxBody ?? 4096;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  // the connect hook below is not called for an IP literal, so check it here
  if (isIP(host) && isBlockedAddress(host)) throw new BlockedAddressError(host);

  const agent = new Agent({
    connect: {
      // Resolve once, refuse if ANY address is private, and connect to what was
      // checked: a name that answers differently a moment later gets nowhere.
      lookup: (hostname, options, callback) => {
        resolve(hostname).then(
          (addresses) => {
            if (!addresses.length || addresses.some((a) => isBlockedAddress(a.address))) {
              return callback(new BlockedAddressError(hostname), '', 0);
            }
            if ((options as { all?: boolean }).all) return callback(null, addresses);
            return callback(null, addresses[0]!.address, addresses[0]!.family);
          },
          (err) => callback(err, '', 0),
        );
      },
    },
  });
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: init.headers,
      body: init.body,
      redirect: 'manual',
      dispatcher: agent,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    const chunks: Buffer[] = [];
    let size = 0;
    if (res.body) {
      for await (const chunk of res.body) {
        chunks.push(Buffer.from(chunk));
        size += chunk.length;
        if (size >= maxBody) break;
      }
    }
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers),
      body: Buffer.concat(chunks).subarray(0, maxBody).toString('utf8'),
    };
  } catch (err) {
    // undici wraps the connect error: surface the block as itself
    const cause = (err as { cause?: unknown }).cause;
    throw cause instanceof BlockedAddressError ? cause : err;
  } finally {
    void agent.destroy();
  }
}
