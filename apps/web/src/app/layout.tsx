import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";

import { REPO_URL } from "@/lib/site";

import "./globals.css";

export const metadata: Metadata = {
  title: "URLGen",
  description: "Edge URL shortener with real-time analytics",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-plane text-ink antialiased">
        <header className="border-b border-hairline bg-surface">
          <div className="mx-auto flex max-w-5xl items-center gap-3 px-4 py-3">
            <Link href="/" className="text-sm font-semibold text-ink">
              URLGen
            </Link>
            <span className="hidden text-xs text-ink-3 sm:inline">
              Edge shortener &amp; analytics
            </span>
            <nav className="ml-auto flex items-center gap-4 text-xs">
              <Link href="/how-it-works" className="text-ink-2 hover:text-ink">
                How it works
              </Link>
              <a
                href={REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-ink-2 hover:text-ink"
              >
                GitHub ↗
              </a>
            </nav>
          </div>
        </header>
        <main className="mx-auto max-w-5xl px-4 py-6">{children}</main>
      </body>
    </html>
  );
}
