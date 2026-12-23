import type { Metadata } from "next";
import { RunDetail } from "@/components/run-detail";
import { RECORDINGS } from "@/lib/demo-client";
import { RESCUES } from "@/lib/rescue";

export const metadata: Metadata = { title: "Run" };
export const generateStaticParams = () => [...RECORDINGS, ...RESCUES].map((r) => ({ id: r.initial.run.id }));

export default async function DemoRun({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <RunDetail key={id} runId={decodeURIComponent(id)} />;
}
