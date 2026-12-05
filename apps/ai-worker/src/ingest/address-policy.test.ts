import { describe, expect, it } from "vitest";
import { isBlockedAddress } from "./address-policy.js";

describe("isBlockedAddress", () => {
  it.each([
    ["127.0.0.1", "loopback"],
    ["127.255.255.254", "loopback, end of /8"],
    ["0.0.0.0", "this network"],
    ["10.1.2.3", "private 10/8"],
    ["172.16.0.1", "private 172.16/12"],
    ["172.31.255.255", "private 172.16/12, end"],
    ["192.168.1.1", "private 192.168/16 (home router)"],
    ["169.254.169.254", "cloud metadata (link-local)"],
    ["100.64.0.1", "carrier-grade NAT"],
    ["224.0.0.1", "multicast"],
    ["255.255.255.255", "broadcast"],
    ["::1", "IPv6 loopback"],
    ["::", "IPv6 unspecified"],
    ["fe80::1", "IPv6 link-local"],
    ["fd00::1", "IPv6 unique local"],
    ["::ffff:127.0.0.1", "IPv4-mapped loopback (dotted)"],
    ["::ffff:7f00:1", "IPv4-mapped loopback (hex)"],
    ["::ffff:169.254.169.254", "IPv4-mapped metadata"],
    ["64:ff9b::a00:1", "NAT64 wrapping 10.0.0.1"],
    ["::127.0.0.1", "IPv4-compatible loopback (deprecated form)"],
    ["::ffff:0:127.0.0.1", "IPv4-translated loopback (SIIT)"],
    ["not-an-ip", "garbage fails closed"],
    ["", "empty fails closed"],
  ])("blocks %s (%s)", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    ["93.184.215.14", "public IPv4"],
    ["8.8.8.8", "public DNS"],
    ["172.32.0.1", "just outside 172.16/12"],
    ["11.0.0.1", "just outside 10/8"],
    ["2606:4700:4700::1111", "public IPv6"],
    ["::ffff:8.8.8.8", "IPv4-mapped public"],
  ])("allows %s (%s)", (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
});
