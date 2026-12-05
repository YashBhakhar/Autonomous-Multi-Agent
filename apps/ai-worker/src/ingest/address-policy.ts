import { BlockList, isIP } from "node:net";

// ssrf guard: anything not on the public internet. ranges from RFC 6890.
const BLOCKED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // 0.0.0.0 reaches localhost on linux/macos
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade nat, some cloud vpcs
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // cloud metadata (169.254.169.254)
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

const BLOCKED_IPV6: ReadonlyArray<readonly [string, number]> = [
  ["::", 128],
  ["::1", 128],
  // BlockList doesn't check these deprecated ipv4 wrappings against the ipv4
  // rules, and some hosts route them to the wrapped address, so block them whole
  ["::", 96], // ipv4-compatible, ::127.0.0.1
  ["::ffff:0:0:0", 96], // ipv4-translated, ::ffff:0:127.0.0.1
  ["64:ff9b::", 96], // nat64, wraps an ipv4 that could be private
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
];

const blockList = new BlockList();
for (const [network, prefix] of BLOCKED_IPV4) blockList.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of BLOCKED_IPV6) blockList.addSubnet(network, prefix, "ipv6");
// ipv4-mapped (::ffff:127.0.0.1) is checked against the ipv4 rules by BlockList itself

// non-ip input is blocked too (fail closed)
export function isBlockedAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 0) return true;
  return blockList.check(ip, version === 4 ? "ipv4" : "ipv6");
}

export type AddressPolicy = (ip: string) => boolean;
