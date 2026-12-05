import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Research Engine",
  description: "Submit a research question and watch the agents work.",
};

/** Wraps every page. A Server Component: it renders on the server only. */
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-zinc-50 text-zinc-900 antialiased dark:bg-zinc-950 dark:text-zinc-100">
        <header className="border-b border-zinc-200 dark:border-zinc-800">
          <div className="mx-auto flex max-w-3xl items-baseline gap-6 px-4 py-4">
            <Link href="/" className="font-semibold tracking-tight">
              Research Engine
            </Link>
            <nav className="flex gap-4 text-sm text-zinc-600 dark:text-zinc-400">
              <Link href="/" className="hover:text-zinc-900 dark:hover:text-zinc-100">
                New job
              </Link>
              <Link href="/jobs" className="hover:text-zinc-900 dark:hover:text-zinc-100">
                Jobs
              </Link>
              <Link href="/stats" className="hover:text-zinc-900 dark:hover:text-zinc-100">
                Stats
              </Link>
            </nav>
          </div>
        </header>
        <main className="mx-auto max-w-3xl px-4 py-8">{children}</main>
      </body>
    </html>
  );
}
