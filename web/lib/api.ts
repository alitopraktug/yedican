import { RECORDED_RUNS } from "./mock-data";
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
  simulateDisconnect?: (runId: string) => void;
}

const runtimeEvents = new Map<string, RunEvent[]>(
  RECORDED_RUNS.map((s) => [s.initial.run.id, [...s.events]])
);

const activeStreams = new Map<
  string,
  Set<{ disconnect: () => void }>
>();

function getScenario(runId: string) {
  return RECORDED_RUNS.find((s) => s.initial.run.id === runId);
}

function buildState(runId: string): { run: Run; steps: Step[]; events: RunEvent[] } {
  const scenario = getScenario(runId);
  if (!scenario) {
    throw new Error(`Run not found: ${runId}`);
  }
  const events = runtimeEvents.get(runId) ?? [];
  const reduced = reduceEvents(
    createInitialRunState(scenario.initial.run, scenario.initial.steps),
    events
  );
  // Restore output from recorded final steps only after that step succeeded.
  const finalStepById = new Map(scenario.final.steps.map((s) => [s.id, s]));
  const succeededStepIds = new Set(
    events.filter((e) => e.type === "step_succeeded" && e.step_id).map((e) => e.step_id!)
  );
  const steps = reduced.steps.map((s) => ({
    ...s,
    output: succeededStepIds.has(s.id) ? (finalStepById.get(s.id)?.output ?? s.output) : null,
  }));
  return { run: reduced.run, steps, events };
}

export const mockClient: YediCanClient = {
  async listRuns(limit = 50, cursor) {
    const safeLimit = Math.min(Math.max(limit, 1), 200);
    const offset = cursor ? Number.parseInt(cursor, 10) : 0;
    const start = Number.isFinite(offset) && offset >= 0 ? offset : 0;

    const allRuns = RECORDED_RUNS.map((s) => buildState(s.initial.run.id).run).sort((a, b) => {
      const timeCmp = b.created_at.localeCompare(a.created_at);
      return timeCmp !== 0 ? timeCmp : b.id.localeCompare(a.id);
    });

    const items = allRuns.slice(start, start + safeLimit);
    const nextOffset = start + items.length;
    return {
      items,
      next_cursor: nextOffset < allRuns.length ? String(nextOffset) : null,
    };
  },

  async getRun(id) {
    return buildState(id).run;
  },

  async getSteps(runId) {
    return buildState(runId).steps;
  },

  async getEvents(runId, after = 0, limit = 500) {
    const events = runtimeEvents.get(runId) ?? [];
    const items = events.filter((e) => e.seq > after).slice(0, limit);
    const last_seq = events[events.length - 1]?.seq ?? 0;
    return { items, last_seq };
  },

  async cancelRun(runId) {
    const { run, events } = buildState(runId);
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
    for (const scenario of RECORDED_RUNS) {
      const runId = scenario.initial.run.id;
      const { run, steps, events } = buildState(runId);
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
          run_id: runId,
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
        // Match real engine order: approval_resolved -> run_resumed -> step_started -> step_succeeded -> run_finished
        const nextAttempt = run.attempt + 1;
        const stepAttempt = step.attempt + 1;
        const costUsedAfter = run.cost_used + step.cost;
        newEvents.push(
          {
            seq: seq++,
            run_id: runId,
            step_id: null,
            type: "run_resumed",
            at: now,
            data: { worker_id: "worker-mock", attempt: nextAttempt, from_index: step.index },
          },
          {
            seq: seq++,
            run_id: runId,
            step_id: step.id,
            type: "step_started",
            at: now,
            data: { worker_id: "worker-mock", attempt: stepAttempt },
          },
          {
            seq: seq++,
            run_id: runId,
            step_id: step.id,
            type: "step_succeeded",
            at: now,
            data: { cost: step.cost, cost_used: costUsedAfter },
          },
          {
            seq: seq++,
            run_id: runId,
            step_id: null,
            type: "run_finished",
            at: now,
            data: { status: "succeeded", error: null },
          }
        );
      } else {
        newEvents.push({
          seq: seq++,
          run_id: runId,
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

      runtimeEvents.set(runId, [...events, ...newEvents]);
      const updated = buildState(runId).steps.find((s) => s.id === stepId);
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

    const disconnect = () => {
      if (stopped) return;
      stopped = true;
      timers.forEach(clearTimeout);
      handlers.onStatusChange?.("disconnected");
      activeStreams.get(runId)?.delete(entry);
    };
    const entry = { disconnect };

    let set = activeStreams.get(runId);
    if (!set) {
      set = new Set();
      activeStreams.set(runId, set);
    }
    set.add(entry);

    return disconnect;
  },

  simulateDisconnect(runId) {
    const set = activeStreams.get(runId);
    if (!set) return;
    for (const entry of [...set]) {
      entry.disconnect();
    }
  },
};

export const apiClient: YediCanClient = mockClient;
