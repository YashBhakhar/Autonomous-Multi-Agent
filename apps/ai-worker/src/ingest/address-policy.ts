import { BlockList, isIP } from "node:net";

/**
 * SSRF address policy (Phase 6.1): which IP addresses the worker must NEVER
 * connect to on behalf of a user-supplied URL.
 *
 * Everything that is not on the public internet is blocked: the machine
 * itself (loopback), the private network around it, link-local (where cloud
 * metadata services live: 169.254.169.254 hands out cloud credentials), and
 * the reserved/special ranges. Each range is [address, prefix length].
 *
 * Sources: IANA IPv4/IPv6 Special-Purpose Address Registries (RFC 6890).
 */
const BLOCKED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this network"; 0.0.0.0 reaches localhost on Linux/macOS
  ["10.0.0.0", 8], // private (RFC 1918)
  ["100.64.0.0", 10], // carrier-grade NAT, also used by some cloud VPCs
  ["127.0.0.0", 8], // loopback: the worker's own machine (Postgres, Redis...)
  ["169.254.0.0", 16], // link-local: cloud metadata endpoints
  ["172.16.0.0", 12], // private (RFC 1918)
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation (TEST-NET-1)
  ["192.168.0.0", 16], // private (RFC 1918): home/office LAN, routers
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation (TEST-NET-2)
  ["203.0.113.0", 24], // documentation (TEST-NET-3)
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, incl. broadcast 255.255.255.255
];

const BLOCKED_IPV6: ReadonlyArray<readonly [string, number]> = [
  ["::", 128], // unspecified (like 0.0.0.0)
  ["::1", 128], // loopback
  // Two old ways to wrap an IPv4 address, both deprecated: "IPv4-compatible"
  // (::127.0.0.1) and "IPv4-translated" (::ffff:0:127.0.0.1). BlockList does
  // NOT check them against the IPv4 rules (it does for ::ffff:…, see below).
  // Windows and a default Linux answer ENETUNREACH (measured, 10.1), but a
  // host with a tunnel or translator configured might route them to the
  // wrapped address, so the rule shouldn't depend on the OS. No public site
  // uses either form, so block them whole. (Found by a property test.)
  ["::", 96], // IPv4-compatible (RFC 4291 §2.5.5.1, deprecated)
  ["::ffff:0:0:0", 96], // IPv4-translated (RFC 2765, SIIT)
  ["64:ff9b::", 96], // NAT64: wraps an IPv4 address, which could be a private one
  ["100::", 64], // discard
  ["2001:db8::", 32], // documentation
  ["fc00::", 7], // unique local (the IPv6 "private network")
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
];

const blockList = new BlockList();
for (const [network, prefix] of BLOCKED_IPV4) blockList.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of BLOCKED_IPV6) blockList.addSubnet(network, prefix, "ipv6");
// IPv4-mapped IPv6 (::ffff:127.0.0.1, also written ::ffff:7f00:1) needs no
// rule of its own: BlockList checks it against the IPv4 rules above
// (address-policy.test.ts pins that behaviour down).

/**
 * True if `ip` must not be connected to. Anything that isn't a valid IP
 * address is blocked too: fail closed, never open.
 */
export function isBlockedAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 0) return true;
  return blockList.check(ip, version === 4 ? "ipv4" : "ipv6");
}

/** Signature of the policy, so tests can swap in a different one. */
export type AddressPolicy = (ip: string) => boolean;
