"use client";

import { createContext, type ReactNode, useContext, useState } from "react";
import { createApiClient } from "@/lib/api-client";
import type { Client } from "@/lib/client";

/** Where the pages get their data from, and the address that their links start with. */
export interface Panel {
  client: Client;
  base: "" | "/demo";
}

export const PanelContext = createContext<Panel | null>(null);

export function usePanel(): Panel {
  const panel = useContext(PanelContext);
  if (!panel) throw new Error("this component needs a panel around it");
  return panel;
}

export function LivePanel({ apiUrl, children }: { apiUrl: string; children: ReactNode }) {
  const [panel] = useState<Panel>(() => ({ client: createApiClient(apiUrl), base: "" }));
  return <PanelContext value={panel}>{children}</PanelContext>;
}
