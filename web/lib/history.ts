import type { Run, RunEvent, Step } from "./types.ts";

function is<T extends RunEvent["type"]>(event: RunEvent, type: T): event is RunEvent<T> {
  return event.type === type;
}

/** Leaves out the steps that these events add. */
export function withoutAdded(steps: Step[], events: RunEvent[]): Step[] {
  const added = new Set(events.flatMap((e) => (is(e, "steps_added") ? e.data.steps.map((s) => s.id) : [])));
  return added.size === 0 ? steps : steps.filter((s) => !added.has(s.id));
}

/** The state a run had before its first event, apart from steps added later (see `withoutAdded`). */
export function atTheStart(run: Run, steps: Step[]): { run: Run; steps: Step[] } {
  return {
    run: {
      ...run, status: "queued", started_at: null, finished_at: null, worker_id: null, attempt: 0, cost_used: 0,
      last_seq: 0, error: null,
    },
    steps: steps.map((s) => ({
      ...s, status: "pending", attempt: 0, worker_id: null, started_at: null, finished_at: null, output: null,
      error: null,
      approval: s.approval && {
        ...s.approval, requested_at: null, expires_at: null, decision: null, decided_by: null, decided_at: null,
        reason: null,
      },
    })),
  };
}

export type SegmentEnd = "open" | "succeeded" | "retry" | "failed" | "lost" | "approved" | "rejected" | "expired"
  | "cancelled";

/** One stretch of the run map. `from` and `to` are event numbers, both included. */
export interface Segment {
  from: number;
  to: number;
  worker: string | null; // null while the run waits for a person
  attempt: number;
  end: SegmentEnd;
}

export interface RunMap {
  length: number;
  workers: string[]; // in order of appearance, which fixes their colours
  holders: Segment[]; // who held the run
  steps: Record<string, Segment[]>; // by step id
}

export function buildMap(events: RunEvent[]): RunMap {
  const map: RunMap = { length: 0, workers: [], holders: [], steps: {} };
  let holder: Segment | null = null;
  let step: Segment | null = null;

  const openHolder = (seq: number, worker: string, attempt: number) => {
    if (!map.workers.includes(worker)) map.workers.push(worker);
    holder = { from: seq, to: seq, worker, attempt, end: "open" };
    map.holders.push(holder);
  };
  const openStep = (id: string, segment: Segment) => {
    step = segment;
    (map.steps[id] ??= []).push(segment);
  };
  const close = (segment: Segment | null, end: SegmentEnd) => {
    if (segment && segment.end === "open") segment.end = end;
  };

  for (const event of events) {
    const { seq } = event;
    map.length = seq;
    for (const open of [holder, step] as (Segment | null)[]) if (open?.end === "open") open.to = seq;

    if (is(event, "run_started")) openHolder(seq, event.data.worker_id, 1);
    else if (is(event, "run_resumed")) {
      const before = holder as Segment | null;
      if (before?.end === "open") { // that worker was asked to stop and handed the run over
        before.to = seq - 1;
        close(before, "succeeded");
      }
      openHolder(seq, event.data.worker_id, event.data.attempt);
    } else if (is(event, "step_started")) {
      const { worker_id: worker, attempt } = event.data;
      openStep(event.step_id!, { from: seq, to: seq, worker, attempt, end: "open" });
    } else if (is(event, "step_succeeded")) close(step, "succeeded");
    else if (is(event, "step_failed")) close(step, event.data.will_retry ? "retry" : "failed");
    else if (is(event, "worker_lost")) {
      close(step, "lost");
      close(holder, "lost");
    } else if (is(event, "approval_requested")) {
      close(holder, "succeeded");
      openStep(event.step_id!, { from: seq, to: seq, worker: null, attempt: 0, end: "open" });
    } else if (is(event, "approval_resolved")) {
      const ends = { approve: "approved", reject: "rejected", expired: "expired" } as const;
      close(step, ends[event.data.decision]);
    } else if (is(event, "run_finished")) {
      close(step, "cancelled");
      close(holder, event.data.status);
    }
  }
  return map;
}

/** What happened, in one sentence. */
export function describeEvent(event: RunEvent, steps: Step[]): string {
  const name = steps.find((s) => s.id === event.step_id)?.name ?? "step";
  if (is(event, "run_queued")) return "Run added to the queue";
  if (is(event, "run_started")) return `${event.data.worker_id} picked up the run`;
  if (is(event, "step_started")) {
    const again = event.data.attempt > 1 ? `, attempt ${event.data.attempt}` : "";
    return `${event.data.worker_id} started ${name}${again}`;
  }
  if (is(event, "step_succeeded")) return `${name} succeeded`;
  if (is(event, "step_failed")) {
    return `${name} failed: ${event.data.error.message}${event.data.will_retry ? " (will retry)" : ""}`;
  }
  if (is(event, "worker_lost")) return `${event.data.worker_id} stopped responding and lost the run`;
  if (is(event, "run_resumed")) {
    const next = steps.find((s) => s.index === event.data.from_index);
    return `${event.data.worker_id} continued the run from ${next?.name ?? `step ${event.data.from_index + 1}`}`;
  }
  if (is(event, "approval_requested")) return `${name} needs approval (${event.data.approval.risk} risk)`;
  if (is(event, "approval_resolved")) {
    const { decision, decided_by: by, reason } = event.data;
    if (decision === "expired") return `Nobody decided on ${name} in time`;
    return `${by ?? "Someone"} ${decision === "approve" ? "approved" : "rejected"} ${name}${reason ? `: ${reason}` : ""}`;
  }
  if (is(event, "steps_added")) return `${name} decided what comes next: ${event.data.steps.map((s) => s.name).join(", ")}`;
  if (is(event, "run_finished")) {
    return `Run ${event.data.status}${event.data.error ? `: ${event.data.error.message}` : ""}`;
  }
  return event.type;
}

/** The state of the whole run, in one or two sentences. */
export function describeRun(run: Run, steps: Step[], events: RunEvent[]): string {
  const done = steps.filter((s) => s.status === "succeeded").length;
  const progress = `${done} of ${steps.length} steps finished`;
  const map = buildMap(events);
  const lost = map.holders.filter((h) => h.end === "lost").length;
  const interrupted = steps.filter((s) => map.steps[s.id]?.some((g) => g.end === "lost")).map((s) => s.name);

  switch (run.status) {
    case "queued":
      return `Waiting for a free worker. ${progress}.`;
    case "running":
      if (run.worker_id === null) return `Its worker was lost. Waiting for another one to continue. ${progress}.`;
      return `${run.worker_id} is working on it. ${progress}.`;
    case "waiting_approval": {
      const step = steps.find((s) => s.status === "waiting_approval");
      return `Paused before ${step?.name ?? "a step"} until someone decides. No worker is kept busy.`;
    }
    case "cancelled":
      return `Cancelled. ${progress}.`;
    case "succeeded": {
      if (lost === 0) return "All steps finished.";
      const workers = lost === 1 ? "1 worker was" : `${lost} workers were`;
      const again = interrupted.length > 0 ? ` Only ${interrupted.join(", ")} had to run again.` : "";
      return `All steps finished, although ${workers} lost on the way.${again}`;
    }
    case "failed": {
      if (run.error?.code === "approval_expired") return `Nobody decided in time. ${progress}.`;
      if (run.error?.code === "approval_rejected") {
        const by = steps.find((s) => s.approval?.decision === "reject")?.approval?.decided_by ?? "Someone";
        return `${by} rejected it: ${run.error.message}. ${progress}.`;
      }
      return `${run.error?.message ?? "The run failed"}. ${progress}.`;
    }
  }
}
