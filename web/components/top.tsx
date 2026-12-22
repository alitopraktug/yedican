import Link from "next/link";
import { ThemeToggle } from "./theme-toggle";

export const SOURCE = "https://github.com/alitopraktug/yedican";

export function Top({ home }: { home: "/" | "/demo" }) {
  return (
    <header className="top">
      <Link href={home} className="brand" aria-label={home === "/" ? "YediCan, all runs" : "YediCan, start page"}>
        {/* Seven lives, the third one lost. */}
        <svg viewBox="0 0 44 16" aria-hidden="true">
          {[0, 1, 2, 3, 4, 5, 6].map((i) => (
            <rect key={i} x={i * 6 + 1} y={i === 2 ? 8 : 2} width="3.5" height={i === 2 ? 6 : 12} rx="1"
              className={i === 2 ? "lost" : undefined} />
          ))}
        </svg>
        YediCan
      </Link>
      <a href={SOURCE} className="source">GitHub</a>
      <ThemeToggle />
    </header>
  );
}
