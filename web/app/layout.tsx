import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/schibsted-grotesk";
import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(process.env.YEDICAN_SITE ?? "http://localhost:3000"),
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
      <body>{children}</body>
    </html>
  );
}
