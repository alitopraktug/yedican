"use client";

import Link from "next/link";
import { useCallback, useMemo, useState } from "react";
import { dateTime, duration, howOften } from "@/lib/format";
import { describeRun } from "@/lib/history";
import { replayToSeq } from "@/lib/reducer";
import type { StreamStatus } from "@/lib/stream";
import { useRun } from "@/lib/use-run";
import { ApprovalBox } from "./approval-box";
import { EventLog } from "./event-log";
import { usePanel } from "./panel";
import { RunMap } from "./run-map";
import { Cost, Status } from "./status";
import { StepPanel } from "./step-panel";

const STREAM: Record<StreamStatus, string> = {
  connecting: "Connecting…",
  live: "Live",
  reconnecting: "Connection lost, trying again…",
  finished: "",
};

export function RunDetail({ runId }: { runId: string }) {
  const { client, base } = usePanel();
  const home = base || "/";
  const { live, status, error, reload } = useRun(client, runId);
  const [replaySeq, setReplaySeq] = useState<number | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);

  const shown = useMemo(() => {
    if (!live) return null;
    if (replaySeq === null) return live.state;
    return replayToSeq(live.start.run, live.start.steps, live.state.events, replaySeq);
  }, [live, replaySeq]);
  const seek = useCallback((seq: number | null) => setReplaySeq(seq), []);

  if (error) {
    return (
      <div className="empty">
        <h1>This run cannot be shown</h1>
        <p role="alert">{error}</p>
        <button type="button" onClick={reload}>Try again</button> <Link href={home}>All runs</Link>
      </div>
    );
  }
  if (!live || !shown) {
    return <p className="quiet">{status === "reconnecting" ? STREAM.reconnecting : "Loading the run…"}</p>;
  }

  const { events } = live.state;
  const { run, steps } = shown;
  // Without a choice, follow what the last shown event is about.
  const touched = [...shown.events].reverse().find((e) => e.step_id)?.step_id;
  const step = steps.find((s) => s.id === (chosen ?? touched)) ?? steps[0];
  const answer = run.status === "succeeded" ? answerOf(live.outputs[steps[steps.length - 1]?.id ?? ""]) : null;
  const waiting = replaySeq === null ? steps.find((s) => s.status === "waiting_approval") : undefined;

  return (
    <>
      <Link href={home} className="up">All runs</Link>
      <div className="title-row">
        <h1>{run.name}</h1>
        <Status status={run.status} />
        <span className={`stream ${status}`} role="status">{STREAM[status]}</span>
        {!live.state.run.finished_at && <CancelButton runId={runId} />}
      </div>
      <p className="summary">{describeRun(run, steps, shown.events)}</p>

      <dl className="facts run-facts">
        <div><dt>Cost</dt><dd><Cost used={run.cost_used} limit={run.cost_limit} /></dd></div>
        <div><dt>Picked up</dt><dd>{howOften(run.attempt)}</dd></div>
        <div><dt>Held by</dt><dd>{run.worker_id ?? "nobody"}</dd></div>
        <div><dt>Created</dt><dd>{dateTime(run.created_at)}</dd></div>
        {run.started_at && run.finished_at && (
          <div><dt>Took</dt><dd>{duration(Date.parse(run.finished_at) - Date.parse(run.started_at))}</dd></div>
        )}
      </dl>

      {waiting && <ApprovalBox key={waiting.id} step={waiting} />}

      {answer !== null && (
        <section className="panel answer" aria-labelledby="answer-title">
          <h2 id="answer-title">Answer</h2>
          <p>{answer}</p>
        </section>
      )}

      <RunMap events={events} steps={live.state.steps} known={new Set(steps.map((s) => s.id))} seq={replaySeq ?? live.state.lastSeq} replaying={replaySeq !== null}
        selected={step?.id ?? null} onSeek={seek} onSelect={setChosen} />

      <div className="columns">
        {step && <StepPanel step={step} output={live.outputs[step.id]} />}
        <EventLog events={events} steps={live.state.steps} seq={replaySeq ?? live.state.lastSeq}
          onSeek={(seq) => { setChosen(null); setReplaySeq(seq >= live.state.lastSeq ? null : seq); }} />
      </div>
    </>
  );
}

/** An agent ends with `{ answer }`. Other steps can return anything. */
function answerOf(output: unknown): string | null {
  const answer = (output as { answer?: unknown } | null | undefined)?.answer;
  return typeof answer === "string" ? answer : null;
}

function CancelButton({ runId }: { runId: string }) {
  const { client } = usePanel();
  const [phase, setPhase] = useState<"idle" | "sure" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  async function cancel() {
    setPhase("sent");
    setError(null);
    try {
      await client.cancelRun(runId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The run could not be cancelled.");
      setPhase("idle");
    }
  }

  return (
    <span className="cancel">
      {error && <span role="alert" className="bad">{error}</span>}
      {phase === "idle" && <button type="button" onClick={() => setPhase("sure")}>Cancel run…</button>}
      {phase === "sure" && (
        <>
          <span>Stop before the next step?</span>
          <button type="button" className="danger" onClick={() => void cancel()}>Cancel run</button>
          <button type="button" onClick={() => setPhase("idle")}>Keep it</button>
        </>
      )}
      {phase === "sent" && <span className="quiet">Stopping before the next step…</span>}
    </span>
  );
}
