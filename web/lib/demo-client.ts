import { ApiError, type Client, type SocketHandlers } from "./client.ts";
import { createInitialRunState, reduceEvents, type RunState } from "./reducer.ts";
import { RESCUES } from "./rescue.ts";
import recordings from "./runs.json" with { type: "json" };
import type { Run, RunEvent, Step } from "./types.ts";

export interface Recording {
  scenario: string;
  initial: { run: Run; steps: Step[] };
  events: RunEvent[];
  final: { run: Run; steps: Step[] };
}

export const RECORDINGS = recordings as unknown as Recording[];

interface DemoRun {
  listed: boolean;
  initial: { run: Run; steps: Step[] };
  events: RunEvent[];
  outputs: unknown[]; // by step index
  sockets: Map<SocketHandlers, () => void>; // with what to clean up
  coming: RunEvent[]; // the rest of the run after a decision, sent one by one
  cancelled: boolean;
}

const MINUTE = 60_000;

/**
 * Plays back runs recorded from the real engine (docs/examples/runs.json), so the panel works without a server.
 *
 * Only times, names and the operator's own words are changed. After a decision the run goes on with the recorded
 * events of a run that got the same decision.
 */
export function createDemoClient(eventDelayMs = 900, now = Date.now()): Client & { dropConnections(): void } {
  const runs = new Map<string, DemoRun>();

  // All recordings are from the same few minutes. Spread them out, with the one waiting for a decision as the newest.
  [...RECORDINGS, ...RESCUES].forEach((recording, i) => {
    const age = i === 0 ? 0.2 : 7 + i * 13;
    const offset = now - age * MINUTE - Date.parse(recording.initial.run.created_at);
    const moved = shiftTimes({ initial: recording.initial, events: recording.events }, offset);
    runs.set(recording.initial.run.id, {
      ...moved,
      listed: i < RECORDINGS.length, // the others are the same goal again and again, see components/experiment.tsx
      outputs: recording.final.steps.map((s) => s.output),
      sockets: new Map(),
      coming: [],
      cancelled: false,
    });
  });

  const find = (id: string): DemoRun => {
    const run = runs.get(id);
    if (!run) throw new ApiError("not_found", "There is no run with this id.");
    return run;
  };
  const stateOf = (run: DemoRun): RunState =>
    reduceEvents(createInitialRunState(run.initial.run, run.initial.steps), run.events);
  const stepsOf = (run: DemoRun): Step[] =>
    stateOf(run).steps.map((s) => ({ ...s, output: s.status === "succeeded" ? run.outputs[s.index] : null }));

  const send = (run: DemoRun, event: Pick<RunEvent, "type" | "step_id" | "data">) => {
    const full: RunEvent = {
      ...event, run_id: run.initial.run.id, seq: run.events.length + 1, at: new Date().toISOString(),
    };
    run.events.push(full);
    for (const socket of [...run.sockets.keys()]) socket.onEvent(full);
  };
  const finishCancelled = (run: DemoRun) => {
    run.coming = [];
    send(run, { type: "run_finished", step_id: null, data: { status: "cancelled", error: null } });
  };
  const sendNext = (run: DemoRun) => {
    const next = run.coming.shift();
    if (!next) return;
    if (run.cancelled && next.type === "step_started") return finishCancelled(run);
    send(run, next);
    if (run.coming.length > 0) setTimeout(() => sendNext(run), eventDelayMs);
  };

  const continueAs = (run: DemoRun, scenario: "approved" | "rejected" | "expired", words: object) => {
    const source = RECORDINGS.find((r) => r.scenario === scenario)!;
    run.outputs = source.final.steps.map((s) => s.output);
    run.coming = source.events.slice(run.events.length).map((event) => {
      const index = source.initial.steps.findIndex((s) => s.id === event.step_id);
      const data = event.type === "approval_resolved" ? { ...event.data, ...words } : event.data;
      return { ...event, data, step_id: index < 0 ? null : run.initial.steps[index]!.id } as RunEvent;
    });
    if (scenario === "rejected") {
      const reason = (words as { reason: string }).reason;
      const last = run.coming[run.coming.length - 1]!;
      last.data = { status: "failed", error: { code: "approval_rejected", message: reason } };
    }
    sendNext(run); // the decision itself is visible at once
  };
  const expireIfDue = (run: DemoRun) => {
    const waiting = stateOf(run).steps.find((s) => s.status === "waiting_approval");
    const due = waiting?.approval?.expires_at;
    if (due && Date.parse(due) <= Date.now()) continueAs(run, "expired", {});
  };

  return {
    async listRuns(limit, cursor) {
      const all = [...runs.values()].filter((r) => r.listed).map((r) => stateOf(r).run)
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
      const start = cursor ? all.findIndex((r) => r.id === cursor) + 1 : 0;
      const items = all.slice(start, start + limit);
      return { items, next_cursor: start + limit < all.length ? items[items.length - 1]!.id : null };
    },
    async getRun(id) {
      return stateOf(find(id)).run;
    },
    async getSteps(id) {
      return stepsOf(find(id));
    },
    async getEvents(id, after, limit) {
      const run = find(id);
      expireIfDue(run);
      return { items: run.events.slice(after, after + limit), last_seq: run.events.length };
    },
    async cancelRun(id) {
      const run = find(id);
      if (stateOf(run).run.finished_at) throw new ApiError("conflict", "The run has already finished.");
      run.cancelled = true;
      if (run.coming.length === 0) finishCancelled(run);
    },
    async decide(stepId, { decision, decided_by, reason }) {
      const run = [...runs.values()].find((r) => r.initial.steps.some((s) => s.id === stepId));
      if (!run) throw new ApiError("not_found", "There is no step with this id.");
      expireIfDue(run);
      if (stepsOf(run).find((s) => s.id === stepId)!.status !== "waiting_approval") {
        throw new ApiError("conflict", "This was already decided, or the time ran out.");
      }
      if (decision === "reject" && !reason) throw new ApiError("invalid", "A rejection needs a reason.");
      continueAs(run, decision === "approve" ? "approved" : "rejected", { decided_by, reason: reason ?? null });
      return stepsOf(run).find((s) => s.id === stepId)!;
    },
    openStream(id, after, handlers) {
      const run = find(id);
      const opening = setTimeout(() => {
        handlers.onOpen();
        for (const event of run.events.slice(after)) handlers.onEvent(event);
      }, 0);
      const expiry = setInterval(() => expireIfDue(run), 1000);
      const cleanUp = () => {
        clearTimeout(opening);
        clearInterval(expiry);
        run.sockets.delete(handlers);
      };
      run.sockets.set(handlers, cleanUp);
      return cleanUp;
    },
    dropConnections() {
      for (const run of runs.values()) {
        for (const [socket, cleanUp] of [...run.sockets]) {
          cleanUp();
          socket.onClose();
        }
      }
    },
  };
}

/** Copy a value and move every ISO time in it. */
function shiftTimes<T>(value: T, offsetMs: number): T {
  return JSON.parse(JSON.stringify(value), (_key, v) =>
    typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:/.test(v)
      ? new Date(Date.parse(v) + offsetMs).toISOString()
      : v,
  ) as T;
}

export const demoClient = createDemoClient();
