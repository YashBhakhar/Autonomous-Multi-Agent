import { createHash } from "node:crypto";
import { Readability } from "@mozilla/readability";
import { JSDOM, VirtualConsole } from "jsdom";
import { FetchSourceError } from "./errors.js";
import type { FetchedPage } from "./safe-fetch.js";

/** The clean text of one source, ready for chunking (6.2) and the `sources` row (6.3). */
export interface ExtractedDocument {
  /** Where the content came from, after redirects. Goes into `sources.url`. */
  url: string;
  title: string | null;
  byline: string | null;
  siteName: string | null;
  /**
   * The main content as plain text: one blank line between blocks, and
   * headings kept as "## Heading" lines so the chunker (6.2) can carry the
   * section title along with each chunk.
   */
  text: string;
  /** sha256 (hex) of `text`. Goes into `sources.content_hash`. */
  contentHash: string;
}

/** Block elements that end a paragraph in the extracted text. */
const BLOCK_SELECTOR =
  "p, h1, h2, h3, h4, h5, h6, li, pre, blockquote, figcaption, dt, dd, tr, div, section, article, table, ul, ol";

/**
 * Turns a fetched page into clean text.
 *  - text/html: Mozilla Readability (Firefox Reader View's algorithm) keeps
 *    the article and drops navigation, ads, cookie banners, footers...
 *  - text/plain: decoded as is.
 */
export function extractDocument(page: FetchedPage): ExtractedDocument {
  const extracted =
    page.mediaType === "text/html"
      ? extractHtml(page)
      : { title: null, byline: null, siteName: null, text: decodeText(page.body, page.charset) };

  const text = normaliseText(extracted.text);
  if (!text) {
    throw new FetchSourceError("no_content", `No readable text at ${page.finalUrl}`, false);
  }
  return { url: page.finalUrl, ...extracted, text, contentHash: sha256(text) };
}

function extractHtml(page: FetchedPage) {
  // jsdom here is a PARSER, not a browser. Its defaults matter for safety:
  //  - runScripts is off: the page's <script> tags never execute;
  //  - resources are not loaded: no <img>, <link>, <iframe> is fetched, so
  //    the page can't make US send requests (that would be SSRF again).
  // `url` only resolves relative links; nothing is fetched from it.
  // Passing the raw bytes + contentType lets jsdom pick the charset from the
  // header or, failing that, from <meta charset> in the page.
  const dom = new JSDOM(page.body, {
    url: page.finalUrl,
    contentType: page.charset ? `text/html; charset=${page.charset}` : "text/html",
    virtualConsole: new VirtualConsole(), // silences "Could not parse CSS" noise
  });
  try {
    const doc = dom.window.document;
    unwrapHeadings(doc);
    // Readability MUTATES the document it gets, and returns null when it
    // can't find an article-like block (e.g. a short page or a link list).
    const article = new Readability(doc).parse();
    const root = doc.createElement("div");
    root.innerHTML = article?.content ?? doc.body?.innerHTML ?? "";
    return {
      title: clean(article?.title) ?? clean(doc.title),
      byline: clean(article?.byline),
      siteName: clean(article?.siteName),
      text: htmlToText(root),
    };
  } finally {
    dom.window.close(); // free the DOM now instead of waiting for the GC
  }
}

/** Text a heading wrapper may hold besides the heading: "[edit]", "#", "¶", "Copy link". */
const MAX_WRAPPER_EXTRA_CHARS = 20;

/**
 * Lifts headings out of small wrapper <div>s, BEFORE Readability runs.
 *
 * Many sites wrap each heading with a link next to it:
 *   Wikipedia:  <div class="mw-heading"><h2>Overview</h2><span>[<a>edit</a>]</span></div>
 *   docs sites: <div class="heading"><h2>Install</h2><a href="#install">#</a></div>
 * Readability deletes a <div> whose text is mostly link text ("link
 * density"), and "Overview[edit]" is about a third link. So short headings
 * silently disappeared, and the chunker (6.2) lost its section titles.
 * Replacing the wrapper with the bare heading drops the link noise and keeps
 * the heading. Only wrappers with little extra text qualify, so a real
 * content block that merely starts with a heading is left alone.
 */
function unwrapHeadings(doc: Document): void {
  for (const heading of doc.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    const wrapper = heading.parentElement;
    if (wrapper?.tagName !== "DIV") continue;
    const headingCount = wrapper.querySelectorAll("h1, h2, h3, h4, h5, h6").length;
    const extra = (wrapper.textContent ?? "").length - (heading.textContent ?? "").length;
    if (headingCount === 1 && extra <= MAX_WRAPPER_EXTRA_CHARS) wrapper.replaceWith(heading);
  }
}

/**
 * HTML → text that keeps the structure the chunker needs. textContent alone
 * glues blocks together ("...end of para.Start of next"), so first mark
 * where blocks end, and turn headings into "## Heading".
 */
function htmlToText(root: Element): string {
  const doc = root.ownerDocument;
  // In HTML, a newline INSIDE a paragraph is just a space ("can abuse⏎
  // functionality" renders on one line). Collapse it first, or the text would
  // keep the page's source line-wrapping, and so would the hash. <pre> is the
  // exception: there, whitespace is the content.
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement?.closest("pre")) {
      node.textContent = (node.textContent ?? "").replace(/\s+/g, " ");
    }
  }
  for (const br of root.querySelectorAll("br")) br.replaceWith(doc.createTextNode("\n"));
  // Code blocks become Markdown fences. Code often has lines like
  // "# version in filename" (shell/Python/YAML comments) that would otherwise
  // look exactly like our "# Heading" lines; the chunker ignores headings
  // inside a fence.
  for (const pre of root.querySelectorAll("pre")) {
    pre.prepend(doc.createTextNode("\n```\n"));
    pre.append(doc.createTextNode("\n```\n"));
  }
  for (const heading of root.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    const level = Number(heading.tagName.slice(1));
    heading.prepend(doc.createTextNode(`\n${"#".repeat(level)} `));
  }
  for (const block of root.querySelectorAll(BLOCK_SELECTOR)) {
    block.append(doc.createTextNode("\n\n"));
  }
  return root.textContent ?? "";
}

function decodeText(body: Buffer, charset: string | undefined): string {
  try {
    return new TextDecoder(charset ?? "utf-8").decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body); // unknown charset label
  }
}

/**
 * Whitespace normalisation, so the hash depends on the CONTENT only:
 * the same article re-served with different indentation or line endings
 * gets the same content_hash.
 */
export function normaliseText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ") // any run of whitespace except newlines → one space
    .replace(/ *\n */g, "\n") // no spaces at line starts/ends
    .replace(/\n{3,}/g, "\n\n") // at most one blank line
    .trim();
}

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed : null;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
