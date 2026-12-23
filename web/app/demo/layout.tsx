import type { Metadata } from "next";
import { DemoPanel } from "@/components/demo-panel";

export const metadata: Metadata = { title: { default: "Demo · YediCan", template: "%s · Demo · YediCan" } };

export default function DemoLayout({ children }: { children: React.ReactNode }) {
  return <DemoPanel site={Boolean(process.env.YEDICAN_SITE)}>{children}</DemoPanel>;
}
