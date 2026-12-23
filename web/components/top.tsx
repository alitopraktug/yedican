import Link from "next/link";
import { ThemeToggle } from "./theme-toggle";

export const SOURCE = "https://github.com/alitopraktug/yedican";

/** `other` is the address of the same page in the other language. */
export function Top({ home, lang = "en", other }: { home: string; lang?: "en" | "tr"; other?: string }) {
  return (
    <header className="top">
      <Link href={home} className="brand" aria-label={lang === "tr" ? "YediCan, başlangıç" : "YediCan, start"}>
        {/* Seven lives, the third one lost. */}
        <svg viewBox="0 0 44 16" aria-hidden="true">
          {[0, 1, 2, 3, 4, 5, 6].map((i) => (
            <rect key={i} x={i * 6 + 1} y={i === 2 ? 8 : 2} width="3.5" height={i === 2 ? 6 : 12} rx="1"
              className={i === 2 ? "lost" : undefined} />
          ))}
        </svg>
        YediCan
      </Link>
      <nav aria-label={lang === "tr" ? "Bağlantılar" : "Links"}>
        {other && <Link href={other} lang={lang === "tr" ? "en" : "tr"}>{lang === "tr" ? "English" : "Türkçe"}</Link>}
        <a href={SOURCE}>GitHub</a>
      </nav>
      <ThemeToggle lang={lang} />
    </header>
  );
}
