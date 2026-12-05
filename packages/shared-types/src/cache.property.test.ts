import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { normaliseQuery, normaliseUrl } from "./cache.js";

// normalisers must be idempotent and remove only the differences they promise to
// random unicode rarely hits the rules: aim at case, spacing, trailing punctuation, NFKC, İ/Σ/ß
const tricky = fc
  .array(
    fc.constantFrom(
      "a",
      "Z",
      "7",
      " ",
      "  ",
      "\t",
      "\n",
      " ",
      "　",
      "?",
      "!",
      ".",
      "-",
      "ﬁ",
      "Ａ",
      "İ",
      "Σ",
      "ß",
      "é",
      "é",
      "🙂",
    ),
    { maxLength: 30 },
  )
  .map((parts) => parts.join(""));
const anyQuery = fc.oneof(tricky, fc.string({ unit: "binary", maxLength: 200 }));

describe("normaliseQuery (properties)", () => {
  it("is idempotent", () => {
    fc.assert(
      fc.property(anyQuery, (q) => {
        const once = normaliseQuery(q);
        expect(normaliseQuery(once)).toBe(once);
      }),
    );
  });

  it("never leaves edge whitespace, double spaces, trailing ? ! . or ASCII capitals", () => {
    fc.assert(
      fc.property(anyQuery, (q) => {
        const n = normaliseQuery(q);
        expect(n).toBe(n.trim());
        expect(n).not.toMatch(/\s\s/);
        expect(n).not.toMatch(/[?!.]$/);
        expect(n).not.toMatch(/[A-Z]/);
      }),
    );
  });

  it("ignores case, spacing and a trailing ?/!/. in plain ASCII questions", () => {
    const word = fc.stringMatching(/^[A-Za-z0-9]{1,8}$/);
    const gap = fc.stringMatching(/^[ \t\n]{1,3}$/);
    const ending = fc.constantFrom("", "?", "!", ".", "??", "?!", " ?");
    fc.assert(
      fc.property(
        fc.array(fc.tuple(word, gap), { minLength: 1, maxLength: 8 }),
        ending,
        (words, end) => {
          const messy = words.map(([w, g]) => w + g).join("") + end;
          const clean = words.map(([w]) => w.toLowerCase()).join(" ");
          expect(normaliseQuery(messy)).toBe(clean);
        },
      ),
    );
  });

  it("keeps word order (conservative: 'rag vs fine-tuning' ≠ 'fine-tuning vs rag')", () => {
    const word = fc.stringMatching(/^[a-z]{1,8}$/);
    fc.assert(
      fc.property(fc.uniqueArray(word, { minLength: 2, maxLength: 6 }), (words) => {
        const reversed = [...words].reverse();
        expect(normaliseQuery(words.join(" "))).not.toBe(normaliseQuery(reversed.join(" ")));
      }),
    );
  });
});

describe("normaliseUrl (properties)", () => {
  const url = fc.webUrl({ withQueryParameters: true });

  it("is idempotent", () => {
    fc.assert(
      fc.property(fc.webUrl({ withQueryParameters: true, withFragments: true }), (u) => {
        const once = normaliseUrl(u);
        expect(normaliseUrl(once)).toBe(once);
      }),
    );
  });

  it("ignores the #fragment (the server never sees it)", () => {
    fc.assert(
      fc.property(url, fc.webFragments(), (u, fragment) => {
        expect(normaliseUrl(`${u}#${fragment}`)).toBe(normaliseUrl(u));
      }),
    );
  });

  it("ignores the case of the host, but keeps the query string", () => {
    fc.assert(
      fc.property(url, fc.webQueryParameters(), (u, query) => {
        // no global URL in this package, so read the host by hand
        const host = /^[a-z]+:\/\/([^/?#]+)/.exec(u)![1]!;
        expect(normaliseUrl(u.replace(host, host.toUpperCase()))).toBe(normaliseUrl(u));
        if (query && !u.includes("?")) {
          expect(normaliseUrl(`${u}?${query}`)).not.toBe(normaliseUrl(u));
        }
      }),
    );
  });
});
