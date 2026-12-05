"use client";

import { useEffect } from "react";
import { sourceAnchor } from "@/lib/report";

// jumping to a #fragment doesn't open a <details> by itself
function openTarget(hash: string) {
  const target = hash ? document.getElementById(decodeURIComponent(hash.slice(1))) : null;
  if (target instanceof HTMLDetailsElement) target.open = true;
}

export function SourceLink({ n, title }: { n: number; title: string }) {
  return (
    <a
      href={`#${sourceAnchor(n)}`}
      // clicking the same marker twice fires no hashchange, so open on click too
      onClick={() => openTarget(`#${sourceAnchor(n)}`)}
      title={title}
      aria-label={`Source ${n}: ${title}`}
      className="ml-1 inline-block rounded px-1 align-super text-[0.7rem] font-medium leading-none text-blue-700 tabular-nums hover:bg-blue-50 hover:underline dark:text-blue-400 dark:hover:bg-blue-950"
    >
      [{n}]
    </a>
  );
}

export function OpenSourceFromHash() {
  useEffect(() => {
    const onHashChange = () => openTarget(window.location.hash);
    onHashChange();
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  return null;
}
