import type { Approval, ErrorInfo, Run, RunEvent, Step } from "./types.ts";

export interface HandoverRecord {
  seq: number;
  at: string;
  lost_worker_id: string | null;
  resumed_worker_id: string;
  attempt: number;
  from_index: number;
}

export interface RunState {
  run: Run;
  steps: Step[];
  events: RunEvent[];
  lastSeq: number;
  pendingGapFrom: number | null;
  buffered: Record<number, RunEvent>;
  handovers: HandoverRecord[];
  lastLostWorkerId: string | null;
}

function cloneStep(step: Step): Step {
  return {
    ...step,
    error: step.error ? { ...step.error } : null,
    approval: step.approval ? { ...step.approval } : null,
  };
}

export function createInitialRunState(baseRun: Run, baseSteps: Step[]): RunState {
  return {
    run: {
      ...baseRun,
      error: baseRun.error ? { ...baseRun.error } : null,
    },
    steps: [...baseSteps].map(cloneStep).sort((a, b) => a.index - b.index),
    events: [],
    lastSeq: 0,
    pendingGapFrom: null,
    buffered: {},
    handovers: [],
    lastLostWorkerId: null,
  };
}

function applySingleEvent(state: RunState, event: RunEvent): RunState {
  const run: Run = {
    ...state.run,
    last_seq: event.seq,
    error: state.run.error ? { ...state.run.error } : null,
  };
  let steps = state.steps.map(cloneStep);
  const step = event.step_id ? steps.find((s) => s.id === event.step_id) : undefined;
  let handovers = state.handovers;
  let lastLostWorkerId = state.lastLostWorkerId;

  switch (event.type) {
    case "run_queued": {
      run.status = "queued";
      break;
    }
    case "run_started": {
      const data = event.data as { worker_id: string };
      run.status = "running";
      run.started_at = run.started_at ?? event.at;
      run.worker_id = data.worker_id;
      run.attempt = Math.max(run.attempt, 1);
      break;
    }
    case "step_started": {
      const data = event.data as { worker_id: string; attempt: number };
      if (step) {
        step.status = "running";
        step.worker_id = data.worker_id;
        step.attempt = data.attempt;
        step.started_at = event.at;
        step.finished_at = null;
        step.error = null;
        // Every attempt is charged when it starts.
        run.cost_used += step.cost;
      }
      break;
    }
    case "step_succeeded": {
      const data = event.data as { cost: number; cost_used: number };
      if (step) {
        step.status = "succeeded";
        step.cost = data.cost;
        step.finished_at = event.at;
        step.error = null;
      }
      // Confirmed authoritative cost from engine.
      run.cost_used = data.cost_used;
      break;
    }
    case "step_failed": {
      const data = event.data as { error: ErrorInfo; will_retry: boolean };
      if (step) {
        step.status = data.will_retry ? "pending" : "failed";
        step.error = { ...data.error };
        step.finished_at = event.at;
      }
      break;
    }
    case "worker_lost": {
      // Engine emits worker_lost with step_id: null.
      const data = event.data as { worker_id: string };
      lastLostWorkerId = data.worker_id;
      if (run.worker_id === data.worker_id) {
        run.worker_id = null;
      }
      for (const s of steps) {
        if (s.worker_id === data.worker_id && s.status === "running") {
          s.status = "pending"; // worker_id stays: it tells who tried last
        }
      }
      break;
    }
    case "run_resumed": {
      const data = event.data as {
        worker_id: string;
        attempt: number;
        from_index: number;
      };
      run.status = "running";
      run.worker_id = data.worker_id;
      run.attempt = data.attempt;
      handovers = [
        ...handovers,
        {
          seq: event.seq,
          at: event.at,
          lost_worker_id: lastLostWorkerId,
          resumed_worker_id: data.worker_id,
          attempt: data.attempt,
          from_index: data.from_index,
        },
      ];
      lastLostWorkerId = null;
      break;
    }
    case "approval_requested": {
      const data = event.data as { approval: Approval };
      run.status = "waiting_approval";
      run.worker_id = null;
      if (step) {
        step.status = "waiting_approval";
        step.approval = { ...data.approval };
      }
      break;
    }
    case "approval_resolved": {
      const data = event.data as {
        decision: "approve" | "reject" | "expired";
        decided_by: string | null;
        reason: string | null;
      };
      if (step) {
        if (step.approval) {
          step.approval = {
            ...step.approval,
            decision: data.decision,
            decided_by: data.decided_by,
            decided_at: event.at,
            reason: data.reason,
          };
        }
        step.status = "pending";
      }
      if (data.decision === "approve") {
        run.status = "queued";
      }
      break;
    }
    case "steps_added": {
      const added = (event.data as { steps: Step[] }).steps;
      const ids = new Set(added.map((s) => s.id));
      // They may be here already, if the steps were loaded after they had been added.
      steps = [...steps.filter((s) => !ids.has(s.id)), ...added.map(cloneStep)];
      break;
    }
    case "run_finished": {
      const data = event.data as {
        status: "succeeded" | "failed" | "cancelled";
        error: ErrorInfo | null;
      };
      run.status = data.status;
      run.finished_at = event.at;
      run.error = data.error ? { ...data.error } : null;
      run.worker_id = null;
      // For any run status, remaining open steps become cancelled.
      for (const s of steps) {
        if (
          s.status === "pending" ||
          s.status === "running" ||
          s.status === "waiting_approval"
        ) {
          s.status = "cancelled";
        }
      }
      break;
    }
  }

  return {
    ...state,
    run,
    steps,
    events: [...state.events, event],
    lastSeq: event.seq,
    handovers,
    lastLostWorkerId,
  };
}

/**
 * Pure reducer:
 * - Ignores events with seq <= lastSeq (duplicates / stale).
 * - Buffers out-of-order / future events when seq > lastSeq + 1 and sets pendingGapFrom.
 * - Drains contiguous events strictly in seq order.
 */
export function reduceEvent(state: RunState, event: RunEvent): RunState {
  if (event.seq <= state.lastSeq) {
    return state;
  }

  const buffered: Record<number, RunEvent> = {
    ...state.buffered,
    [event.seq]: event,
  };

  if (event.seq > state.lastSeq + 1) {
    return {
      ...state,
      buffered,
      pendingGapFrom: state.lastSeq,
    };
  }

  let next: RunState = {
    ...state,
    buffered,
    pendingGapFrom: null,
  };

  while (next.buffered[next.lastSeq + 1]) {
    const seq = next.lastSeq + 1;
    const ev = next.buffered[seq]!;
    const remaining = { ...next.buffered };
    delete remaining[seq];
    next = applySingleEvent({ ...next, buffered: remaining }, ev);
  }

  const bufferedKeys = Object.keys(next.buffered).map(Number);
  if (bufferedKeys.length > 0) {
    next = { ...next, pendingGapFrom: next.lastSeq };
  }

  return next;
}

export function reduceEvents(state: RunState, events: RunEvent[]): RunState {
  let next = state;
  for (const event of events) {
    next = reduceEvent(next, event);
  }
  return next;
}

export function replayToSeq(
  baseRun: Run,
  baseSteps: Step[],
  events: RunEvent[],
  upToSeq: number
): RunState {
  const initial = createInitialRunState(baseRun, baseSteps);
  const filtered = [...events]
    .filter((e) => e.seq <= upToSeq)
    .sort((a, b) => a.seq - b.seq);
  return reduceEvents(initial, filtered);
}
