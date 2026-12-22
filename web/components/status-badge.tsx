import type { RunStatus, StepStatus } from "@/lib/types";

type Status = RunStatus | StepStatus;

const STYLES: Record<Status, { label: string; icon: string; cls: string }> = {
  queued: { label: "queued", icon: "○", cls: "border-slate-300 bg-slate-50 text-slate-700" },
  pending: { label: "pending", icon: "·", cls: "border-slate-200 bg-white text-slate-600" },
  running: { label: "running", icon: "◐", cls: "border-sky-300 bg-sky-50 text-sky-900" },
  waiting_approval: {
    label: "waiting approval",
    icon: "!",
    cls: "border-amber-400 bg-amber-50 text-amber-900",
  },
  succeeded: {
    label: "succeeded",
    icon: "✓",
    cls: "border-emerald-300 bg-emerald-50 text-emerald-900",
  },
  failed: { label: "failed", icon: "✕", cls: "border-rose-300 bg-rose-50 text-rose-900" },
  cancelled: {
    label: "cancelled",
    icon: "⊘",
    cls: "border-slate-400 bg-slate-200 text-slate-800",
  },
};

export function StatusBadge({ status }: { status: Status }) {
  const s = STYLES[status];
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs font-medium ${s.cls}`}
    >
      <span aria-hidden="true">{s.icon}</span>
      <span>{s.label}</span>
    </span>
  );
}
