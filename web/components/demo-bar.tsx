"use client";

import { usePathname } from "next/navigation";
import { demoClient } from "@/lib/demo-client";

export function DemoBar() {
  const onRun = usePathname().startsWith("/runs/");
  return (
    <aside className="demo-bar" aria-label="About this demo">
      <span>Demo: runs recorded from the real engine, with times moved to today. Nothing is executed.</span>
      {onRun && (
        <button type="button" onClick={() => demoClient.dropConnections()}>Cut the connection</button>
      )}
    </aside>
  );
}
