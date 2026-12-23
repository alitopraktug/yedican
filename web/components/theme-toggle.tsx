"use client";

import { useEffect, useState } from "react";

type Theme = "system" | "light" | "dark";

const WORDS = { en: ["Theme", "System theme", "Light", "Dark"], tr: ["Tema", "Sistem teması", "Açık", "Koyu"] };

export function ThemeToggle({ lang }: { lang: "en" | "tr" }) {
  const [label, system, light, dark] = WORDS[lang];
  const [theme, setTheme] = useState<Theme>("system");
  useEffect(() => {
    const saved = document.documentElement.dataset.theme;
    if (saved === "light" || saved === "dark") setTheme(saved);
  }, []);

  function choose(next: Theme) {
    setTheme(next);
    if (next === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem("theme", next);
    } catch {
      // Storage is blocked: the choice lasts until the page is closed.
    }
  }

  return (
    <label className="theme">
      <span className="hidden">{label}</span>
      <select value={theme} onChange={(e) => choose(e.target.value as Theme)}>
        <option value="system">{system}</option>
        <option value="light">{light}</option>
        <option value="dark">{dark}</option>
      </select>
    </label>
  );
}
