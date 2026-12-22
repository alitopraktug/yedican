"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { demoClient } from "@/lib/demo-client";
import { type Panel, PanelContext } from "./panel";

const DEMO: Panel = { client: demoClient, base: "/demo" };

export function DemoPanel({ children }: { children: ReactNode }) {
  const onRun = usePathname().startsWith("/demo/runs/");
  return (
    <PanelContext value={DEMO}>
      <aside className="demo-bar" aria-label="About this demo">
        <span>Demo: runs recorded from the real engine, with times moved to today. Nothing is executed.</span>
        {onRun && (
          <button type="button" onClick={() => demoClient.dropConnections()}>Cut the connection</button>
        )}
        <Link href="/">Live runs</Link>
      </aside>
      <main>{children}</main>
    </PanelContext>
  );
}
