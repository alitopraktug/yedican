"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { demoClient } from "@/lib/demo-client";
import { type Panel, PanelContext } from "./panel";
import { Top } from "./top";

const DEMO: Panel = { client: demoClient, base: "/demo", list: "/demo/runs" };

/** Around all pages without an API. On the public site (`site`), the start page is at / and there are no live runs. */
export function DemoPanel({ children, site }: { children: ReactNode; site: boolean }) {
  const path = usePathname().replace(/\/$/, "");
  const home = site ? "" : "/demo";
  if (path === home || path === `${home}/tr`) {
    const turkish = path !== home;
    return (
      <div lang={turkish ? "tr" : "en"}>
        <Top home={path || "/"} lang={turkish ? "tr" : "en"} other={turkish ? home || "/" : `${home}/tr`} />
        <PanelContext value={DEMO}><main className="home">{children}</main></PanelContext>
      </div>
    );
  }
  return (
    <PanelContext value={DEMO}>
      <Top home={home || "/"} />
      <aside className="demo-bar" aria-label="About this demo">
        <span>Demo: runs recorded from the real engine, with times moved to today. Nothing is executed.</span>
        {path.startsWith("/demo/runs/") && (
          <button type="button" onClick={() => demoClient.dropConnections()}>Cut the connection</button>
        )}
        <Link href={home || "/"}>What is this?</Link>
        {!site && <Link href="/">Live runs</Link>}
      </aside>
      <main>{children}</main>
    </PanelContext>
  );
}
