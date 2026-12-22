import { MOCK_RUN_BUNDLES } from "./mock-data";
import { createInitialRunState, reduceEvents } from "./reducer";
import type {
  ApprovalRequestBody,
  ListEventsResponse,
  ListRunsResponse,
  Run,
  RunEvent,
  Step,
} from "./types";

export interface StreamHandlers {
  onEvent: (event: RunEvent) => void;
  onStatusChange?: (status: "connected" | "reconnecting" | "disconnected") => void;
  onError?: (err: unknown) => void;
}

export interface YediCanClient {
  listRuns(limit?: number, cursor?: string): Promise<ListRunsResponse>;
  getRun(id: string): Promise<Run>;
  getSteps(runId: string): Promise<Step[]>;
  getEvents(runId: string, after?: number, limit?: number): Promise<ListEventsResponse>;
  cancelRun(runId: string): Promise<void>;
  submitApproval(stepId: string, body: ApprovalRequestBody): Promise<Step>;
  subscribeEvents(runId: string, afterSeq: number, handlers: StreamHandlers): () => void;
}

// Mutable in-memory store so mock cancel / approval actions persist across refetches.
const runtimeEvents = new Map<string, RunEvent[]>(
  MOCK_RUN_BUNDLES.map((b) => [b.baseRun.id, [...b.events]])
);

function getBundle(runId: string) {
  return MOCK_RUN_BUNDLES.find((b) => b.baseRun.id === runId);
}

function buildAuthoritativeRun(runId: string): { run: Run; steps: Step[]; events: RunEvent[] } {
  const bundle = getBundle(runId);
  if (!bundle) {
    throw new Error(`Run not found: ${runId}`);
  }
  const events = runtimeEvents.get(runId) ?? [];
  const reduced = reduceEvents(createInitialRunState(bundle.baseRun, bundle.baseSteps), events);
  // cost_used is charged per attempt on the backend (including failed ones).
  return {
    run: { ...reduced.run, cost_used: bundle.finalCostUsed },
    steps: reduced.steps,
    events,
  };
}

export const mockClient: YediCanClient = {
  async listRuns(limit = 50, cursor) {
    const safeLimit = Math.min(Math.max(limit, 1), 200);
    const offset = cursor ? Number.parseInt(cursor, 10) : 0;
    const start = Number.isFinite(offset) && offset >= 0 ? offset : 0;

    const allRuns = MOCK_RUN_BUNDLES.map((b) => buildAuthoritativeRun(b.baseRun.id).run).sort(
      (a, b) => b.created_at.localeCompare(a.created_at)
    );

    const items = allRuns.slice(start, start + safeLimit);
    const nextOffset = start + items.length;
    return {
      items,
      next_cursor: nextOffset < allRuns.length ? String(nextOffset) : null,
    };
  },

  async getRun(id) {
    return buildAuthoritativeRun(id).run;
  },

  async getSteps(runId) {
    return buildAuthoritativeRun(runId).steps;
  },

  async getEvents(runId, after = 0, limit = 500) {
    const events = runtimeEvents.get(runId) ?? [];
    const items = events.filter((e) => e.seq > after).slice(0, limit);
    const last_seq = events[events.length - 1]?.seq ?? 0;
    return { items, last_seq };
  },

  async cancelRun(runId) {
    const { run, events } = buildAuthoritativeRun(runId);
    if (run.status === "succeeded" || run.status === "failed" || run.status === "cancelled") {
      throw new Error("Run is already finished.");
    }
    const nextSeq = (events[events.length - 1]?.seq ?? 0) + 1;
    const cancelEvent: RunEvent = {
      seq: nextSeq,
      run_id: runId,
      step_id: null,
      type: "run_finished",
      at: new Date().toISOString(),
      data: { status: "cancelled", error: null },
    };
    runtimeEvents.set(runId, [...events, cancelEvent]);
  },

  async submitApproval(stepId, body) {
    if (body.decision === "reject" && !body.reason?.trim()) {
      throw new Error("A reason is required to reject an approval.");
    }
    for (const bundle of MOCK_RUN_BUNDLES) {
      const { steps, events } = buildAuthoritativeRun(bundle.baseRun.id);
      const step = steps.find((s) => s.id === stepId);
      if (!step) continue;
      if (!step.approval || step.approval.decision !== null) {
        throw new Error("Approval already decided or expired (409).");
      }

      const now = new Date().toISOString();
      let seq = (events[events.length - 1]?.seq ?? 0) + 1;
      const newEvents: RunEvent[] = [
        {
          seq: seq++,
          run_id: bundle.baseRun.id,
          step_id: step.id,
          type: "approval_resolved",
          at: now,
          data: {
            decision: body.decision,
            decided_by: body.decided_by,
            reason: body.reason?.trim() || null,
          },
        },
      ];

      if (body.decision === "approve") {
        newEvents.push({
          seq: seq++,
          run_id: bundle.baseRun.id,
          step_id: step.id,
          type: "step_succeeded",
          at: now,
          data: { cost: step.cost, cost_used: bundle.finalCostUsed + step.cost },
        });
        newEvents.push({
          seq: seq++,
          run_id: bundle.baseRun.id,
          step_id: null,
          type: "run_finished",
          at: now,
          data: { status: "succeeded", error: null },
        });
        bundle.finalCostUsed += step.cost;
      } else {
        newEvents.push({
          seq: seq++,
          run_id: bundle.baseRun.id,
          step_id: null,
          type: "run_finished",
          at: now,
          data: {
            status: "failed",
            error: {
              code: "approval_rejected",
              message: "Approval was rejected by operator.",
            },
          },
        });
      }

      runtimeEvents.set(bundle.baseRun.id, [...events, ...newEvents]);
      const updated = buildAuthoritativeRun(bundle.baseRun.id).steps.find((s) => s.id === stepId);
      if (!updated) throw new Error("Step disappeared after approval.");
      return updated;
    }
    throw new Error(`Step not found: ${stepId}`);
  },

  subscribeEvents(runId, afterSeq, handlers) {
    let stopped = false;
    handlers.onStatusChange?.("connected");

    const all = runtimeEvents.get(runId) ?? [];
    const pending = all.filter((e) => e.seq > afterSeq);
    const timers: ReturnType<typeof setTimeout>[] = [];

    pending.forEach((event, idx) => {
      const t = setTimeout(() => {
        if (!stopped) handlers.onEvent(event);
      }, (idx + 1) * 200);
      timers.push(t);
    });

    return () => {
      stopped = true;
      timers.forEach(clearTimeout);
      handlers.onStatusChange?.("disconnected");
    };
  },
};

export const apiClient: YediCanClient = mockClient;
