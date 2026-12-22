"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { demoClient } from "@/lib/demo-client";
import { type Panel, PanelContext } from "./panel";

const DEMO: Panel = { client: demoClient, base: "/demo", list: "/demo/runs" };

export function DemoPanel({ children, live }: { children: ReactNode; live: boolean }) {
  const path = usePathname();
  if (path === "/demo") return <PanelContext value={DEMO}><main className="home">{children}</main></PanelContext>;
  return (
    <PanelContext value={DEMO}>
      <aside className="demo-bar" aria-label="About this demo">
        <span>Demo: runs recorded from the real engine, with times moved to today. Nothing is executed.</span>
        {path.startsWith("/demo/runs/") && (
          <button type="button" onClick={() => demoClient.dropConnections()}>Cut the connection</button>
        )}
        <Link href="/demo">What is this?</Link>
        {live && <Link href="/">Live runs</Link>}
      </aside>
      <main>{children}</main>
    </PanelContext>
  );
}
