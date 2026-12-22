import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: "YediCan — Durable Execution Console",
  description: "Inspect runs, approvals, worker handovers, and event replay.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">
        <header className="border-b border-slate-200 bg-white">
          <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-3 sm:px-6">
            <Link
              href="/"
              className="flex items-center gap-2 text-sm font-semibold tracking-tight text-slate-900"
            >
              <span className="inline-flex h-6 w-6 items-center justify-center rounded border border-slate-300 bg-slate-900 text-xs font-bold text-white">
                7
              </span>
              <span>YediCan</span>
              <span className="font-normal text-slate-500">/ Console</span>
            </Link>
            <span className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-600">
              Mock Mode (Contract v1)
            </span>
          </div>
        </header>
        <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">{children}</main>
      </body>
    </html>
  );
}
