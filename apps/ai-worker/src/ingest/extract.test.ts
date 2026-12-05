import { describe, expect, it } from "vitest";
import { FetchSourceError } from "./errors.js";
import { extractDocument, normaliseText } from "./extract.js";
import type { FetchedPage } from "./safe-fetch.js";

const page = (body: string, extra: Partial<FetchedPage> = {}): FetchedPage => ({
  requestedUrl: "https://example.com/post",
  finalUrl: "https://example.com/post",
  redirects: [],
  status: 200,
  mediaType: "text/html",
  charset: "utf-8",
  body: Buffer.from(body),
  ...extra,
});

const paragraph = (n: number) =>
  `<p>Paragraph ${n} explains how a message queue decouples a fast HTTP API from slow background work, so the API can answer at once while a worker does the heavy lifting.</p>`;

const article = `<!doctype html>
<html><head><title>Queues 101 | Example Blog</title><script>window.track = 1</script></head>
<body>
  <nav><a href="/">Home</a> <a href="/about">About</a> <a href="/subscribe">Subscribe now</a></nav>
  <article>
    <h1>Queues 101</h1>
    <p class="byline">By Ada Lovelace</p>
    ${paragraph(1)}
    ${paragraph(2)}
    <h2>Retries</h2>
    ${paragraph(3)}
    <ul><li>First point about backoff.</li><li>Second point about jitter.</li></ul>
    ${paragraph(4)}
  </article>
  <footer>© 2026 Example Blog. Cookie settings. Privacy policy.</footer>
  <script>document.body.innerHTML = "HACKED"</script>
</body></html>`;

describe("extractDocument", () => {
  const doc = extractDocument(page(article));

  it("keeps the article and drops navigation, footer and scripts", () => {
    expect(doc.text).toContain("Paragraph 1 explains");
    expect(doc.text).toContain("Paragraph 4 explains");
    expect(doc.text).not.toContain("Subscribe now");
    expect(doc.text).not.toContain("Cookie settings");
    expect(doc.text).not.toContain("window.track");
    // The page's script never ran (jsdom's runScripts is off):
    expect(doc.text).not.toContain("HACKED");
  });

  it("keeps paragraph breaks and headings as markdown-style lines", () => {
    expect(doc.text).toMatch(/Paragraph 1[^\n]*\n\nParagraph 2/);
    expect(doc.text).toMatch(/\n## Retries\n/);
    expect(doc.text).toMatch(/First point about backoff\.\n\nSecond point about jitter\./);
  });

  it("returns the title, the final URL and a sha256 content hash", () => {
    expect(doc.title).toMatch(/Queues 101/);
    expect(doc.url).toBe("https://example.com/post");
    expect(doc.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("gives the same hash when only whitespace/markup around the text changes", () => {
    const reformatted = article.replace(/\n\s*/g, "\n\n    ").replace("<nav>", "<nav><a>Login</a>");
    expect(extractDocument(page(reformatted)).contentHash).toBe(doc.contentHash);
  });

  it("treats a newline inside a paragraph as a space (source line-wrapping doesn't matter)", () => {
    const wrapped = article.replace(
      "decouples a fast HTTP API",
      "decouples\n      a fast\n      HTTP API",
    );
    const result = extractDocument(page(wrapped));
    expect(result.text).toContain("decouples a fast HTTP API");
    expect(result.contentHash).toBe(doc.contentHash);
  });

  it("keeps the line breaks inside <pre>, fenced with ``` so '# comments' aren't headings", () => {
    const withCode = article.replace(
      paragraph(4),
      `${paragraph(4)}<pre><code># a shell comment\nline two</code></pre>`,
    );
    expect(extractDocument(page(withCode)).text).toContain(
      "\n```\n# a shell comment\nline two\n```",
    );
  });

  it("keeps short headings that sit in a wrapper with an 'edit' link (Wikipedia layout)", () => {
    // Readability drops a <div> that is mostly link text: "Types[edit]" is.
    const wrapped = (tag: string, title: string) =>
      `<div class="mw-heading"><${tag}>${title}</${tag}><span>[<a href="/edit">edit</a>]</span></div>`;
    const wiki = article
      .replace("<h2>Retries</h2>", wrapped("h2", "Types"))
      .replace(paragraph(4), `${wrapped("h3", "Blind")}${paragraph(4)}`);
    const result = extractDocument(page(wiki));
    expect(result.text).toMatch(/\n## Types\n/);
    expect(result.text).toMatch(/\n### Blind\n/);
    expect(result.text).not.toContain("edit");
  });

  it("gives a different hash when the content changes", () => {
    const edited = article.replace("Paragraph 3", "Paragraph three");
    expect(extractDocument(page(edited)).contentHash).not.toBe(doc.contentHash);
  });

  it("honours a <meta charset> when the header has none", () => {
    const latin1 = Buffer.from(
      `<html><head><meta charset="iso-8859-1"><title>Caf\xe9</title></head><body><p>Caf\xe9 cr\xe8me</p></body></html>`,
      "latin1",
    );
    const result = extractDocument(page("", { body: latin1, charset: undefined }));
    expect(result.text).toContain("Café crème");
  });

  it("falls back to the body for a short page Readability rejects", () => {
    const result = extractDocument(page("<html><body><p>Short note.</p></body></html>"));
    expect(result.text).toBe("Short note.");
  });

  it("decodes text/plain as is", () => {
    const result = extractDocument(
      page("line one\r\nline two\n\n\n\nline three", { mediaType: "text/plain" }),
    );
    expect(result.text).toBe("line one\nline two\n\nline three");
    expect(result.title).toBeNull();
  });

  it("rejects a page with no text (not retryable)", () => {
    const run = () => extractDocument(page("<html><body>   <div></div></body></html>"));
    expect(run).toThrow(FetchSourceError);
    try {
      run();
    } catch (err) {
      expect((err as FetchSourceError).code).toBe("no_content");
      expect((err as FetchSourceError).retryable).toBe(false);
    }
  });
});

describe("normaliseText", () => {
  it("collapses spaces, trims lines and keeps at most one blank line", () => {
    expect(normaliseText("  a \t b \n\n\n\n  c  \r\n d ")).toBe("a b\n\nc\nd");
  });
});
