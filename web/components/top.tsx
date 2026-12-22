import Link from "next/link";
import { ThemeToggle } from "./theme-toggle";

export function Top({ home }: { home: string }) {
  return (
    <header className="top">
      <Link href={home} className="brand" aria-label="YediCan, all runs">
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
  );
}
