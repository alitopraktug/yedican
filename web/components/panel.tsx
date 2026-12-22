"use client";

import { createContext, type ReactNode, useContext, useState } from "react";
import { createApiClient } from "@/lib/api-client";
import type { Client } from "@/lib/client";

/** Where the pages get their data from, and the addresses that they link to. */
export interface Panel {
  client: Client;
  base: "" | "/demo"; // what the address of a run starts with
  list: "/" | "/demo/runs";
}

export const PanelContext = createContext<Panel | null>(null);

export function usePanel(): Panel {
  const panel = useContext(PanelContext);
  if (!panel) throw new Error("this component needs a panel around it");
  return panel;
}

export function LivePanel({ apiUrl, children }: { apiUrl: string; children: ReactNode }) {
  const [panel] = useState<Panel>(() => ({ client: createApiClient(apiUrl), base: "", list: "/" }));
  return <PanelContext value={panel}>{children}</PanelContext>;
}
