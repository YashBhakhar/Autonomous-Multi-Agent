import { createHash } from "node:crypto";
import { Readability } from "@mozilla/readability";
import { JSDOM, VirtualConsole } from "jsdom";
import { FetchSourceError } from "./errors.js";
import type { FetchedPage } from "./safe-fetch.js";

export interface ExtractedDocument {
  // after redirects
  url: string;
  title: string | null;
  byline: string | null;
  siteName: string | null;
  // headings kept as "## Heading" lines for the chunker
  text: string;
  contentHash: string;
}

const BLOCK_SELECTOR =
  "p, h1, h2, h3, h4, h5, h6, li, pre, blockquote, figcaption, dt, dd, tr, div, section, article, table, ul, ol";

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
  // keep jsdom's defaults: no scripts, no subresource loads (would be another ssrf path)
  const dom = new JSDOM(page.body, {
    url: page.finalUrl,
    contentType: page.charset ? `text/html; charset=${page.charset}` : "text/html",
    virtualConsole: new VirtualConsole(), // silences "Could not parse CSS" noise
  });
  try {
    const doc = dom.window.document;
    unwrapHeadings(doc);
    // Readability mutates doc, and returns null on pages with no article-like block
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
    dom.window.close();
  }
}

// room for "[edit]", "#", "¶", "Copy link" next to a heading
const MAX_WRAPPER_EXTRA_CHARS = 20;

// Readability drops link-dense divs, which takes out short headings wrapped
// with an "[edit]" or "#" anchor (wikipedia, docs sites). must run before it.
function unwrapHeadings(doc: Document): void {
  for (const heading of doc.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    const wrapper = heading.parentElement;
    if (wrapper?.tagName !== "DIV") continue;
    const headingCount = wrapper.querySelectorAll("h1, h2, h3, h4, h5, h6").length;
    const extra = (wrapper.textContent ?? "").length - (heading.textContent ?? "").length;
    if (headingCount === 1 && extra <= MAX_WRAPPER_EXTRA_CHARS) wrapper.replaceWith(heading);
  }
}

function htmlToText(root: Element): string {
  const doc = root.ownerDocument;
  // collapse source line-wrapping (outside <pre>) so it doesn't leak into the text and hash
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement?.closest("pre")) {
      node.textContent = (node.textContent ?? "").replace(/\s+/g, " ");
    }
  }
  for (const br of root.querySelectorAll("br")) br.replaceWith(doc.createTextNode("\n"));
  // fence code so "# comment" lines aren't read as headings by the chunker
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

// so content_hash ignores indentation and line endings
export function normaliseText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ") // whitespace except newlines
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function clean(value: string | null | undefined): string | null {
  const trimmed = value?.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed : null;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
