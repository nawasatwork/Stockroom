// Refuses to connect to anything that isn't on the public internet (ADR 0024 §6).
//
// Shops choose addresses that OUR server then calls. Without this, "https://10.0.0.5" or a
// name that points there would let them reach whatever only our server can (SSRF).
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { BlockList, isIP, isIPv4, type LookupFunction } from 'node:net';

/** Ranges that are not public, from the IANA special-purpose address registries. */
const IPV4_NOT_PUBLIC = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata (169.254.169.254)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // old 6to4 relays
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const;

/**
 * IPv6 the other way round: only 2000::/3 is handed out for the public internet. That
 * leaves out loopback, private (fc00::/7), link-local, multicast, IPv4 written as IPv6
 * (::ffff:10.0.0.5) and NAT64, all at once. These parts of it aren't public either:
 */
const IPV6_NOT_PUBLIC = [
  ['2001::', 23], // protocol assignments, Teredo (which hides an IPv4 address)
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 (hides an IPv4 address)
  ['3fff::', 20], // documentation
] as const;

const refused4 = new BlockList();
for (const [net, prefix] of IPV4_NOT_PUBLIC) refused4.addSubnet(net, prefix, 'ipv4');
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
const refused6 = new BlockList();
for (const [net, prefix] of IPV6_NOT_PUBLIC) refused6.addSubnet(net, prefix, 'ipv6');

/** False for anything that isn't an IP address, too. */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !refused4.check(address, 'ipv4');
    case 6:
      return global6.check(address, 'ipv6') && !refused6.check(address, 'ipv6');
    default:
      return false;
  }
}

export class AddressNotAllowedError extends Error {
  constructor() {
    // The address itself stays out: it would tell a stranger what a name means inside.
    super('The address is not on the public internet');
    this.name = 'AddressNotAllowedError';
  }
}

export type Resolver = (hostname: string) => Promise<LookupAddress[]>;

const systemResolver: Resolver = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true }, (error, addresses) => {
      if (error) reject(error);
      else resolve(addresses);
    });
  });

/** Every address of a name (or of a literal IP). Throws unless all of them are public. */
export async function resolvePublic(
  hostname: string,
  resolve: Resolver = systemResolver,
): Promise<LookupAddress[]> {
  const literal = hostname.replace(/^\[(.*)\]$/, '$1');
  const addresses =
    isIP(literal) === 0
      ? await resolve(hostname)
      : [{ address: literal, family: isIPv4(literal) ? 4 : 6 }];
  // One private address among public ones is no mistake worth guessing about.
  if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address))) {
    throw new AddressNotAllowedError();
  }
  return addresses;
}

/**
 * A `lookup` for sockets: what it checked is exactly what the socket then connects to. A
 * check made earlier would leave a gap, because a name can mean something else a moment
 * later (DNS rebinding).
 *
 * Node doesn't call it when the host is already an IP address: check those with
 * resolvePublic before connecting.
 */
export function publicOnlyLookup(resolve?: Resolver): LookupFunction {
  return (hostname, options: LookupOptions, callback) => {
    resolvePublic(hostname, resolve).then(
      (addresses) => {
        const wanted = Number(String(options.family ?? 0).replace('IPv', ''));
        const usable = wanted === 0 ? addresses : addresses.filter((a) => a.family === wanted);
        const [first] = usable;
        if (first === undefined) callback(new Error('No address of this family'), '', 0);
        else if (options.all === true) callback(null, usable);
        else callback(null, first.address, first.family);
      },
      (error: unknown) => {
        callback(error as Error, '', 0);
      },
    );
  };
}
