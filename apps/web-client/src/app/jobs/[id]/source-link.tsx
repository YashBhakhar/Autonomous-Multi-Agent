"use client";

import { useEffect } from "react";
import { sourceAnchor } from "@/lib/report";

/**
 * Phase 9.3: the only browser code in the report view. Each source is a
 * `<details>` (open/close works with no JavaScript, keyboard included). A
 * citation marker is a plain `#source-3` link; these two pieces ALSO open the
 * passage, because jumping to a `<details>` doesn't open it by itself.
 */

/** Opens the source `<details>` the URL's #fragment points at, if any. */
function openTarget(hash: string) {
  const target = hash ? document.getElementById(decodeURIComponent(hash.slice(1))) : null;
  if (target instanceof HTMLDetailsElement) target.open = true;
}

/** A citation marker: "[3]". Jumps to source 3 and opens its passage. */
export function SourceLink({ n, title }: { n: number; title: string }) {
  return (
    <a
      href={`#${sourceAnchor(n)}`}
      // Runs before the browser follows the link: it opens the <details>,
      // then the jump scrolls to it. (Clicking the same marker twice gives no
      // `hashchange`, so the click is the reliable signal.)
      onClick={() => openTarget(`#${sourceAnchor(n)}`)}
      title={title}
      aria-label={`Source ${n}: ${title}`}
      className="ml-1 inline-block rounded px-1 align-super text-[0.7rem] font-medium leading-none text-blue-700 tabular-nums hover:bg-blue-50 hover:underline dark:text-blue-400 dark:hover:bg-blue-950"
    >
      [{n}]
    </a>
  );
}

/**
 * A shared link like `/jobs/…#source-3` (or Back/Forward to one) opens that
 * passage too. Renders nothing.
 */
export function OpenSourceFromHash() {
  useEffect(() => {
    const onHashChange = () => openTarget(window.location.hash);
    onHashChange(); // the hash the page was loaded with
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  return null;
}
