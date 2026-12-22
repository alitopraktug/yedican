export type RunStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "succeeded"
  | "failed"
  | "cancelled";

export type StepStatus =
  | "pending"
  | "running"
  | "waiting_approval"
  | "succeeded"
  | "failed"
  | "cancelled";

export type StepKind = "llm" | "tool" | "code";
export type ApprovalRisk = "low" | "medium" | "high";
export type ApprovalDecision = "approve" | "reject" | "expired";

export interface ErrorInfo {
  code: string;
  message: string;
}

export interface Approval {
  risk: ApprovalRisk;
  summary: string;
  requested_at: string | null;
  expires_at: string | null;
  decision: ApprovalDecision | null;
  decided_by: string | null;
  decided_at: string | null;
  reason: string | null;
}

export interface Run {
  id: string;
  name: string;
  status: RunStatus;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  worker_id: string | null;
  attempt: number;
  cost_used: number;
  cost_limit: number | null;
  last_seq: number;
  error: ErrorInfo | null;
}

export interface Step {
  id: string;
  run_id: string;
  index: number; // starts at 0; display as index + 1
  kind: StepKind;
  name: string;
  status: StepStatus;
  attempt: number;
  worker_id: string | null;
  started_at: string | null;
  finished_at: string | null;
  input: unknown;
  output: unknown | null;
  error: ErrorInfo | null;
  cost: number;
  idempotency_key: string;
  approval: Approval | null;
}

export type EventType =
  | "run_queued"
  | "run_started"
  | "step_started"
  | "step_succeeded"
  | "step_failed"
  | "worker_lost"
  | "run_resumed"
  | "approval_requested"
  | "approval_resolved"
  | "steps_added"
  | "run_finished";

export interface RunEventMap {
  run_queued: Record<string, never>;
  run_started: { worker_id: string };
  step_started: { worker_id: string; attempt: number };
  step_succeeded: { cost: number; cost_used: number };
  step_failed: { error: ErrorInfo; will_retry: boolean };
  worker_lost: { worker_id: string };
  run_resumed: { worker_id: string; attempt: number; from_index: number };
  approval_requested: { approval: Approval };
  approval_resolved: {
    decision: ApprovalDecision;
    decided_by: string | null;
    reason: string | null;
  };
  steps_added: { steps: Step[] }; // added to the end of the run by the step of the event
  run_finished: {
    status: "succeeded" | "failed" | "cancelled";
    error: ErrorInfo | null;
  };
}

export interface RunEvent<T extends EventType = EventType> {
  seq: number;
  run_id: string;
  step_id: string | null;
  type: T;
  at: string;
  data: T extends EventType ? RunEventMap[T] : Record<string, unknown>;
}

export interface ListRunsResponse {
  items: Run[];
  next_cursor: string | null;
}

export interface ListEventsResponse {
  items: RunEvent[];
  last_seq: number;
}

/** What POST /runs takes. */
export interface NewRunBody {
  name: string;
  cost_limit: number | null;
  steps: { kind: Step["kind"]; name: string; input?: unknown; cost?: number; approval?: object | null }[];
}

export interface ApprovalRequestBody {
  decision: "approve" | "reject";
  decided_by: string;
  reason?: string;
}

export interface ApiErrorResponse {
  error: ErrorInfo;
}
