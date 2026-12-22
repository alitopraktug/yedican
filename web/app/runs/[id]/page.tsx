import { RunDetail } from "@/components/run-detail";

export default async function RunDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <RunDetail runId={decodeURIComponent(id)} />;
}
