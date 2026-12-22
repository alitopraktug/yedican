import { buildMap } from "./history.ts";
import recorded from "./rescue.json" with { type: "json" };
import type { Run, RunEvent, Step } from "./types.ts";

/** One goal of an agent, worked on once without a crash and once per step with its worker killed in that step. */
export interface Rescue {
  killed_in: number | null; // index of the step
  killed_at: string | null;
  initial: { run: Run; steps: Step[] };
  events: RunEvent[];
  final: { run: Run; steps: Step[] };
}

export const MODEL = recorded.model;
export const RESCUES = recorded.runs as unknown as Rescue[];

export interface Bar {
  step: number;
  worker: string | null; // null: waits for a person
  from: number; // ms since the run was picked up
  to: number;
  end: "open" | "done" | "killed";
}

export interface Timeline {
  length: number;
  killedAt: number | null;
  noticedAt: number | null; // when another worker took over
  steps: Step[];
  bars: Bar[];
}

export function timeline({ killed_in, killed_at, events, final }: Rescue): Timeline {
  const zero = Date.parse(events.find((e) => e.type === "run_started")!.at);
  const at = (seq: number) => Date.parse(events[seq - 1]!.at) - zero;
  const map = buildMap(events);
  const killedAt = killed_at === null ? null : Date.parse(killed_at) - zero;
  const bars = final.steps.flatMap((step) => map.steps[step.id]!.map((s): Bar => s.end === "lost" && killedAt !== null
    ? { step: step.index, worker: s.worker, from: at(s.from), to: killedAt, end: "killed" }
    : { step: step.index, worker: s.worker, from: at(s.from), to: at(s.to), end: "done" }));
  const taken = events.find((e) => e.type === "worker_lost");
  return {
    length: at(events.length), killedAt, noticedAt: killed_in === null || !taken ? null : at(taken.seq),
    steps: final.steps, bars: bars.sort((a, b) => a.from - b.from),
  };
}

/** What has happened after `ms`. Bars that still go on end there. */
export function until(line: Timeline, ms: number): Bar[] {
  return line.bars.filter((b) => b.from <= ms).map((b) => (b.to > ms ? { ...b, to: ms, end: "open" } : b));
}

export interface Saving {
  kept: number; // finished steps that did not run again
  tokens: number; // that the model read and wrote for them
  ms: number; // that they took
  rescued: number; // ms until the run finished, with the crash
  restarted: number; // the same if it had started over at the moment of the crash
}

/** `whole` is the run without a crash. What starting over takes is added up from it, not measured. */
export function saving(line: Timeline, whole: Timeline): Saving {
  const finished = line.bars.filter((b) => b.worker !== null && b.end === "done" && b.to <= line.killedAt!);
  return {
    kept: finished.length,
    tokens: finished.reduce((sum, b) => sum + tokensOf(line.steps[b.step]!), 0),
    ms: finished.reduce((sum, b) => sum + b.to - b.from, 0),
    rescued: line.length,
    restarted: line.killedAt! + whole.length,
  };
}

export function tokensOf(step: Step): number {
  const { read = 0, written = 0 } = (step.output as { tokens?: { read: number; written: number } } | null)?.tokens ?? {};
  return read + written;
}

/** In words for somebody who sees it for the first time. */
export function plainName(step: Step): string {
  const input = step.input as { name?: string };
  const output = step.output as { tool?: string } | null;
  const decided: Record<string, string> = {
    read_file: "Model asks for the file", run_python: "Model writes a script", save_file: "Model writes the report",
  };
  switch (step.name) {
    case "agent": return decided[output?.tool ?? ""] ?? "Model answers";
    case "read_file": return `Read ${input.name}`;
    case "run_python": return "Run the script";
    case "save_file": return `Save ${input.name}`;
    default: return step.name;
  }
}

export function inWords(ms: number): string {
  const s = Math.round(ms / 1000);
  const parts = [[Math.floor(s / 60), "minute"], [s % 60, "second"]] as const;
  return parts.filter(([n]) => n > 0).map(([n, unit]) => `${n} ${unit}${n === 1 ? "" : "s"}`).join(" ") || "0 seconds";
}

export function minutes(ms: number): string {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
