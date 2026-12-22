import type { Metadata } from "next";
import { DemoPanel } from "@/components/demo-panel";
import { Top } from "@/components/top";

export const metadata: Metadata = { title: { default: "Demo · YediCan", template: "%s · Demo · YediCan" } };

export default function DemoLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Top home="/demo" />
      <DemoPanel live={!process.env.YEDICAN_DEMO_ONLY}>{children}</DemoPanel>
    </>
  );
}
