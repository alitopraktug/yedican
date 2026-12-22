import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/schibsted-grotesk";
import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { DemoBar } from "@/components/demo-bar";
import { ThemeToggle } from "@/components/theme-toggle";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Runs · YediCan", template: "%s · YediCan" },
  description: "Follow and replay runs of the YediCan execution engine.",
};
export const viewport: Viewport = { colorScheme: "light dark" };

// Runs before the first paint, so a saved theme does not flash.
const THEME = `try{const t=localStorage.getItem("theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch{}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: THEME }} /></head>
      <body>
        <header className="top">
          <Link href="/" className="brand" aria-label="YediCan, all runs">
            {/* Seven lives, the third one lost. */}
            <svg viewBox="0 0 44 16" aria-hidden="true">
              {[0, 1, 2, 3, 4, 5, 6].map((i) => (
                <rect key={i} x={i * 6 + 1} y={i === 2 ? 8 : 2} width="3.5" height={i === 2 ? 6 : 12} rx="1"
                  className={i === 2 ? "lost" : undefined} />
              ))}
            </svg>
            YediCan
          </Link>
          <ThemeToggle />
        </header>
        <DemoBar />
        <main>{children}</main>
      </body>
    </html>
  );
}
