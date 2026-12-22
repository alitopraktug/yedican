import type { Run, RunEvent, Step } from "./types";

export interface MockRunBundle {
  baseRun: Run;
  baseSteps: Step[];
  events: RunEvent[];
  /** Authoritative final cost_used charged across all attempts (including failed ones). */
  finalCostUsed: number;
}

function step(
  run_id: string,
  index: number,
  kind: Step["kind"],
  name: string,
  cost: number,
  input: unknown,
  approval: Step["approval"] = null
): Step {
  return {
    id: `${run_id}_step_${index}`,
    run_id,
    index,
    kind,
    name,
    status: "pending",
    attempt: 0,
    worker_id: null,
    started_at: null,
    finished_at: null,
    input,
    output: null,
    error: null,
    cost,
    idempotency_key: `idem_${run_id}_${index}`,
    approval,
  };
}

function ev(
  seq: number,
  run_id: string,
  type: RunEvent["type"],
  at: string,
  step_id: string | null,
  data: object
): RunEvent {
  return { seq, run_id, step_id, type, at, data: data as RunEvent["data"] };
}

function baseRun(
  id: string,
  name: string,
  created_at: string,
  cost_limit: number | null
): Run {
  return {
    id,
    name,
    status: "queued",
    created_at,
    started_at: null,
    finished_at: null,
    worker_id: null,
    attempt: 0,
    cost_used: 0,
    cost_limit,
    last_seq: 0,
    error: null,
  };
}

// 10 scripted runs covering every required scenario (newest first).
export const MOCK_RUN_BUNDLES: MockRunBundle[] = [
  // 1. waiting_approval
  (() => {
    const id = "run_10_waiting";
    const s0 = step(id, 0, "llm", "draft_report", 6, { topic: "Q4 credit risk" });
    const s1 = step(id, 1, "tool", "publish_report", 4, { channel: "exec-board", version: 3 }, {
      risk: "high",
      summary: "Publish finalized report to external executive webhook.",
      requested_at: null,
      expires_at: null,
      decision: null,
      decided_by: null,
      decided_at: null,
      reason: null,
    });
    return {
      baseRun: baseRun(id, "Quarterly Report (Waiting Approval)", "2026-12-22T11:20:00.000Z", 50),
      baseSteps: [s0, s1],
      finalCostUsed: 6,
      events: [
        ev(1, id, "run_queued", "2026-12-22T11:20:00.000Z", null, {}),
        ev(2, id, "run_started", "2026-12-22T11:20:02.000Z", null, { worker_id: "worker-c" }),
        ev(3, id, "step_started", "2026-12-22T11:20:03.000Z", s0.id, { worker_id: "worker-c", attempt: 1 }),
        ev(4, id, "step_succeeded", "2026-12-22T11:20:07.000Z", s0.id, { cost: 6, cost_used: 6 }),
        ev(5, id, "step_started", "2026-12-22T11:20:08.000Z", s1.id, { worker_id: "worker-c", attempt: 1 }),
        ev(6, id, "approval_requested", "2026-12-22T11:20:09.000Z", s1.id, {
          approval: {
            risk: "high",
            summary: "Publish finalized report to external executive webhook.",
            requested_at: "2026-12-22T11:20:09.000Z",
            expires_at: "2026-12-22T12:20:09.000Z",
            decision: null,
            decided_by: null,
            decided_at: null,
            reason: null,
          },
        }),
      ],
    };
  })(),

  // 2. worker lost and resumed
  (() => {
    const id = "run_09_resumed";
    const s0 = step(id, 0, "tool", "fetch_records", 5, { batch: "B-42" });
    const s1 = step(id, 1, "code", "write_ledger", 8, { ledger: "main" });
    const s2 = step(id, 2, "llm", "summarize", 4, { max_tokens: 300 });
    return {
      baseRun: baseRun(id, "Ledger Sync (Worker Lost & Resumed)", "2026-12-22T11:10:00.000Z", 100),
      baseSteps: [s0, s1, s2],
      finalCostUsed: 25,
      events: [
        ev(1, id, "run_queued", "2026-12-22T11:10:00.000Z", null, {}),
        ev(2, id, "run_started", "2026-12-22T11:10:01.000Z", null, { worker_id: "worker-a" }),
        ev(3, id, "step_started", "2026-12-22T11:10:02.000Z", s0.id, { worker_id: "worker-a", attempt: 1 }),
        ev(4, id, "step_succeeded", "2026-12-22T11:10:05.000Z", s0.id, { cost: 5, cost_used: 5 }),
        ev(5, id, "step_started", "2026-12-22T11:10:06.000Z", s1.id, { worker_id: "worker-a", attempt: 1 }),
        ev(6, id, "worker_lost", "2026-12-22T11:10:09.000Z", s1.id, { worker_id: "worker-a" }),
        ev(7, id, "run_resumed", "2026-12-22T11:10:12.000Z", null, { worker_id: "worker-b", attempt: 2, from_index: 1 }),
        ev(8, id, "step_started", "2026-12-22T11:10:13.000Z", s1.id, { worker_id: "worker-b", attempt: 2 }),
        ev(9, id, "step_succeeded", "2026-12-22T11:10:17.000Z", s1.id, { cost: 8, cost_used: 21 }),
        ev(10, id, "step_started", "2026-12-22T11:10:18.000Z", s2.id, { worker_id: "worker-b", attempt: 1 }),
        ev(11, id, "step_succeeded", "2026-12-22T11:10:21.000Z", s2.id, { cost: 4, cost_used: 25 }),
        ev(12, id, "run_finished", "2026-12-22T11:10:22.000Z", null, { status: "succeeded", error: null }),
      ],
    };
  })(),

  // 3. approved
  (() => {
    const id = "run_08_approved";
    const s0 = step(id, 0, "tool", "increase_quota", 3, { tenant: "acme", delta: 100 }, {
      risk: "medium",
      summary: "Increase API quota for tenant acme by 100 units.",
      requested_at: null,
      expires_at: null,
      decision: null,
      decided_by: null,
      decided_at: null,
      reason: null,
    });
    return {
      baseRun: baseRun(id, "Quota Update (Approved)", "2026-12-22T11:00:00.000Z", null),
      baseSteps: [s0],
      finalCostUsed: 3,
      events: [
        ev(1, id, "run_queued", "2026-12-22T11:00:00.000Z", null, {}),
        ev(2, id, "run_started", "2026-12-22T11:00:01.000Z", null, { worker_id: "worker-a" }),
        ev(3, id, "step_started", "2026-12-22T11:00:02.000Z", s0.id, { worker_id: "worker-a", attempt: 1 }),
        ev(4, id, "approval_requested", "2026-12-22T11:00:03.000Z", s0.id, {
          approval: {
            risk: "medium",
            summary: "Increase API quota for tenant acme by 100 units.",
            requested_at: "2026-12-22T11:00:03.000Z",
            expires_at: "2026-12-22T11:30:03.000Z",
            decision: null,
            decided_by: null,
            decided_at: null,
            reason: null,
          },
        }),
        ev(5, id, "approval_resolved", "2026-12-22T11:00:25.000Z", s0.id, {
          decision: "approve",
          decided_by: "ops-lead",
          reason: "Verified customer request.",
        }),
        ev(6, id, "step_succeeded", "2026-12-22T11:00:28.000Z", s0.id, { cost: 3, cost_used: 3 }),
        ev(7, id, "run_finished", "2026-12-22T11:00:29.000Z", null, { status: "succeeded", error: null }),
      ],
    };
  })(),

  // 4. retry after failure
  (() => {
    const id = "run_07_retry";
    const s0 = step(id, 0, "tool", "call_upstream_api", 7, { endpoint: "/v1/sync" });
    return {
      baseRun: baseRun(id, "Upstream Sync (Retry After Failure)", "2026-12-22T10:50:00.000Z", 30),
      baseSteps: [s0],
      finalCostUsed: 14,
      events: [
        ev(1, id, "run_queued", "2026-12-22T10:50:00.000Z", null, {}),
        ev(2, id, "run_started", "2026-12-22T10:50:01.000Z", null, { worker_id: "worker-a" }),
        ev(3, id, "step_started", "2026-12-22T10:50:02.000Z", s0.id, { worker_id: "worker-a", attempt: 1 }),
        ev(4, id, "step_failed", "2026-12-22T10:50:05.000Z", s0.id, {
          error: { code: "upstream_timeout", message: "Upstream timed out after 3s" },
          will_retry: true,
        }),
        ev(5, id, "step_started", "2026-12-22T10:50:08.000Z", s0.id, { worker_id: "worker-a", attempt: 2 }),
        ev(6, id, "step_succeeded", "2026-12-22T10:50:11.000Z", s0.id, { cost: 7, cost_used: 14 }),
        ev(7, id, "run_finished", "2026-12-22T10:50:12.000Z", null, { status: "succeeded", error: null }),
      ],
    };
  })(),

  // 5. rejected
  (() => {
    const id = "run_06_rejected";
    const s0 = step(id, 0, "tool", "delete_archive", 2, { bucket: "audit-2025" }, {
      risk: "high",
      summary: "Delete archive bucket audit-2025 permanently.",
      requested_at: null,
      expires_at: null,
      decision: null,
      decided_by: null,
      decided_at: null,
      reason: null,
    });
    return {
      baseRun: baseRun(id, "Archive Cleanup (Rejected)", "2026-12-22T10:40:00.000Z", 20),
      baseSteps: [s0],
      finalCostUsed: 2,
      events: [
        ev(1, id, "run_queued", "2026-12-22T10:40:00.000Z", null, {}),
        ev(2, id, "run_started", "2026-12-22T10:40:01.000Z", null, { worker_id: "worker-b" }),
        ev(3, id, "step_started", "2026-12-22T10:40:02.000Z", s0.id, { worker_id: "worker-b", attempt: 1 }),
        ev(4, id, "approval_requested", "2026-12-22T10:40:03.000Z", s0.id, {
          approval: {
            risk: "high",
            summary: "Delete archive bucket audit-2025 permanently.",
            requested_at: "2026-12-22T10:40:03.000Z",
            expires_at: "2026-12-22T10:55:03.000Z",
            decision: null,
            decided_by: null,
            decided_at: null,
            reason: null,
          },
        }),
        ev(5, id, "approval_resolved", "2026-12-22T10:40:40.000Z", s0.id, {
          decision: "reject",
          decided_by: "sec-reviewer",
          reason: "Retention policy requires keeping audit logs for 5 years.",
        }),
        ev(6, id, "run_finished", "2026-12-22T10:40:41.000Z", null, {
          status: "failed",
          error: { code: "approval_rejected", message: "Approval was rejected by operator." },
        }),
      ],
    };
  })(),

  // 6. expired
  (() => {
    const id = "run_05_expired";
    const s0 = step(id, 0, "tool", "send_bulk_email", 1, { count: 1200 }, {
      risk: "medium",
      summary: "Send release notes to 1,200 subscribers.",
      requested_at: null,
      expires_at: null,
      decision: null,
      decided_by: null,
      decided_at: null,
      reason: null,
    });
    return {
      baseRun: baseRun(id, "Bulk Notification (Approval Expired)", "2026-12-22T10:30:00.000Z", 20),
      baseSteps: [s0],
      finalCostUsed: 1,
      events: [
        ev(1, id, "run_queued", "2026-12-22T10:30:00.000Z", null, {}),
        ev(2, id, "run_started", "2026-12-22T10:30:01.000Z", null, { worker_id: "worker-a" }),
        ev(3, id, "step_started", "2026-12-22T10:30:02.000Z", s0.id, { worker_id: "worker-a", attempt: 1 }),
        ev(4, id, "approval_requested", "2026-12-22T10:30:03.000Z", s0.id, {
          approval: {
            risk: "medium",
            summary: "Send release notes to 1,200 subscribers.",
            requested_at: "2026-12-22T10:30:03.000Z",
            expires_at: "2026-12-22T10:35:03.000Z",
            decision: null,
            decided_by: null,
            decided_at: null,
            reason: null,
          },
        }),
        ev(5, id, "approval_resolved", "2026-12-22T10:35:03.000Z", s0.id, {
          decision: "expired",
          decided_by: null,
          reason: "Approval window elapsed without a decision.",
        }),
        ev(6, id, "run_finished", "2026-12-22T10:35:04.000Z", null, {
          status: "failed",
          error: { code: "approval_expired", message: "Approval timed out." },
        }),
      ],
    };
  })(),

  // 7. budget_exceeded
  (() => {
    const id = "run_04_budget";
    const s0 = step(id, 0, "llm", "deep_analysis", 12, { docs: 40 });
    const s1 = step(id, 1, "llm", "second_pass", 15, { docs: 40 });
    return {
      baseRun: baseRun(id, "Deep Audit (Budget Exceeded)", "2026-12-22T10:20:00.000Z", 20),
      baseSteps: [s0, s1],
      finalCostUsed: 27,
      events: [
        ev(1, id, "run_queued", "2026-12-22T10:20:00.000Z", null, {}),
        ev(2, id, "run_started", "2026-12-22T10:20:01.000Z", null, { worker_id: "worker-a" }),
        ev(3, id, "step_started", "2026-12-22T10:20:02.000Z", s0.id, { worker_id: "worker-a", attempt: 1 }),
        ev(4, id, "step_succeeded", "2026-12-22T10:20:06.000Z", s0.id, { cost: 12, cost_used: 12 }),
        ev(5, id, "step_started", "2026-12-22T10:20:07.000Z", s1.id, { worker_id: "worker-a", attempt: 1 }),
        ev(6, id, "step_failed", "2026-12-22T10:20:09.000Z", s1.id, {
          error: { code: "budget_exceeded", message: "Estimated cost 27 exceeds limit 20." },
          will_retry: false,
        }),
        ev(7, id, "run_finished", "2026-12-22T10:20:10.000Z", null, {
          status: "failed",
          error: { code: "budget_exceeded", message: "Run stopped because cost limit was reached." },
        }),
      ],
    };
  })(),

  // 8. worker_crash_limit
  (() => {
    const id = "run_03_crash_limit";
    const s0 = step(id, 0, "code", "run_untrusted_script", 4, { script: "oom_loop.py" });
    return {
      baseRun: baseRun(id, "Sandbox Job (Worker Crash Limit)", "2026-12-22T10:10:00.000Z", 50),
      baseSteps: [s0],
      finalCostUsed: 12,
      events: [
        ev(1, id, "run_queued", "2026-12-22T10:10:00.000Z", null, {}),
        ev(2, id, "run_started", "2026-12-22T10:10:01.000Z", null, { worker_id: "worker-a" }),
        ev(3, id, "step_started", "2026-12-22T10:10:02.000Z", s0.id, { worker_id: "worker-a", attempt: 1 }),
        ev(4, id, "worker_lost", "2026-12-22T10:10:05.000Z", s0.id, { worker_id: "worker-a" }),
        ev(5, id, "run_resumed", "2026-12-22T10:10:08.000Z", null, { worker_id: "worker-b", attempt: 2, from_index: 0 }),
        ev(6, id, "step_started", "2026-12-22T10:10:09.000Z", s0.id, { worker_id: "worker-b", attempt: 2 }),
        ev(7, id, "worker_lost", "2026-12-22T10:10:12.000Z", s0.id, { worker_id: "worker-b" }),
        ev(8, id, "run_finished", "2026-12-22T10:10:13.000Z", null, {
          status: "failed",
          error: { code: "worker_crash_limit", message: "Maximum worker crash retries reached." },
        }),
      ],
    };
  })(),

  // 9. cancelled
  (() => {
    const id = "run_02_cancelled";
    const s0 = step(id, 0, "tool", "load_dataset", 3, { source: "s3://demo" });
    const s1 = step(id, 1, "llm", "extract_entities", 9, { model: "local-v1" });
    return {
      baseRun: baseRun(id, "Batch Extract (Cancelled)", "2026-12-22T10:00:00.000Z", 40),
      baseSteps: [s0, s1],
      finalCostUsed: 3,
      events: [
        ev(1, id, "run_queued", "2026-12-22T10:00:00.000Z", null, {}),
        ev(2, id, "run_started", "2026-12-22T10:00:01.000Z", null, { worker_id: "worker-a" }),
        ev(3, id, "step_started", "2026-12-22T10:00:02.000Z", s0.id, { worker_id: "worker-a", attempt: 1 }),
        ev(4, id, "step_succeeded", "2026-12-22T10:00:05.000Z", s0.id, { cost: 3, cost_used: 3 }),
        ev(5, id, "run_finished", "2026-12-22T10:00:06.000Z", null, { status: "cancelled", error: null }),
      ],
    };
  })(),

  // 10. success
  (() => {
    const id = "run_01_success";
    const s0 = step(id, 0, "llm", "plan_steps", 4, { goal: "Verify invoice totals" });
    const s1 = step(id, 1, "code", "check_math", 2, { invoice_id: "INV-99" });
    const s2 = step(id, 2, "tool", "store_result", 1, { status: "verified" });
    return {
      baseRun: baseRun(id, "Invoice Check (Success)", "2026-12-22T09:50:00.000Z", 25),
      baseSteps: [s0, s1, s2],
      finalCostUsed: 7,
      events: [
        ev(1, id, "run_queued", "2026-12-22T09:50:00.000Z", null, {}),
        ev(2, id, "run_started", "2026-12-22T09:50:01.000Z", null, { worker_id: "worker-a" }),
        ev(3, id, "step_started", "2026-12-22T09:50:02.000Z", s0.id, { worker_id: "worker-a", attempt: 1 }),
        ev(4, id, "step_succeeded", "2026-12-22T09:50:05.000Z", s0.id, { cost: 4, cost_used: 4 }),
        ev(5, id, "step_started", "2026-12-22T09:50:06.000Z", s1.id, { worker_id: "worker-a", attempt: 1 }),
        ev(6, id, "step_succeeded", "2026-12-22T09:50:08.000Z", s1.id, { cost: 2, cost_used: 6 }),
        ev(7, id, "step_started", "2026-12-22T09:50:09.000Z", s2.id, { worker_id: "worker-a", attempt: 1 }),
        ev(8, id, "step_succeeded", "2026-12-22T09:50:11.000Z", s2.id, { cost: 1, cost_used: 7 }),
        ev(9, id, "run_finished", "2026-12-22T09:50:12.000Z", null, { status: "succeeded", error: null }),
      ],
    };
  })(),
];
