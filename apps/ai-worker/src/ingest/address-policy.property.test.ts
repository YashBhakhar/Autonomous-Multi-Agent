import { isIP } from "node:net";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isBlockedAddress } from "./address-policy.js";

const byte = fc.integer({ min: 0, max: 255 });
const ipv4 = fc.tuple(byte, byte, byte, byte);

const dotted = (o: number[]) => o.join(".");
// e.g. ::ffff:7f00:1 for 127.0.0.1
const mappedHex = ([a, b, c, d]: number[]) =>
  `::ffff:${((a! << 8) | b!).toString(16)}:${((c! << 8) | d!).toString(16)}`;

describe("isBlockedAddress (properties)", () => {
  it("gives every notation of one IPv4 address the same answer", () => {
    fc.assert(
      fc.property(ipv4, (o) => {
        const v4 = dotted(o);
        const expected = isBlockedAddress(v4);
        for (const form of [`::ffff:${v4}`, `::FFFF:${v4}`, `0:0:0:0:0:ffff:${v4}`, mappedHex(o)]) {
          expect(isBlockedAddress(form), form).toBe(expected);
        }
      }),
    );
  });

  it("blocks the deprecated wrappings of ANY IPv4 address (compatible, translated)", () => {
    fc.assert(
      fc.property(ipv4, (o) => {
        expect(isBlockedAddress(`::${dotted(o)}`)).toBe(true);
        expect(isBlockedAddress(`::ffff:0:${dotted(o)}`)).toBe(true);
      }),
    );
  });

  it.each([
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16],
  ] as const)("blocks every address in %s/%i", (network, prefix) => {
    const base = network.split(".").reduce((n, part) => n * 256 + Number(part), 0);
    const hostBits = 2 ** (32 - prefix);
    fc.assert(
      fc.property(fc.integer({ min: 0, max: hostBits - 1 }), (host) => {
        const n = base + host;
        const ip = [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
        expect(isBlockedAddress(ip), ip).toBe(true);
      }),
    );
  });

  it("fails closed: anything that is not an IP address is blocked", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.string(), fc.domain(), fc.ipV4Extended()).filter((s) => isIP(s) === 0),
        (s) => {
          expect(isBlockedAddress(s)).toBe(true);
        },
      ),
    );
  });
});
