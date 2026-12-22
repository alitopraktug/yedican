import type { RunStatus, StepStatus } from "@/lib/types";
import { Icon, type IconName } from "./icon";

const LOOK: Record<RunStatus | StepStatus, { label: string; icon: IconName }> = {
  queued: { label: "Queued", icon: "dots" },
  pending: { label: "Waiting to run", icon: "dots" },
  running: { label: "Running", icon: "work" },
  waiting_approval: { label: "Needs approval", icon: "hand" },
  succeeded: { label: "Succeeded", icon: "check" },
  failed: { label: "Failed", icon: "cross" },
  cancelled: { label: "Cancelled", icon: "dash" },
};

export function Status({ status }: { status: RunStatus | StepStatus }) {
  const { label, icon } = LOOK[status];
  return (
    <span className={`status ${status}`}>
      <Icon name={icon} spin={status === "running"} />
      {label}
    </span>
  );
}

export function Cost({ used, limit }: { used: number; limit: number | null }) {
  return (
    <span className="cost">
      <span>{used}{limit === null ? "" : ` of ${limit}`}</span>
      {limit !== null && (
        <span className="meter" aria-hidden="true">
          <span style={{ width: `${Math.min(100, limit > 0 ? (used / limit) * 100 : 100)}%` }} />
        </span>
      )}
    </span>
  );
}
