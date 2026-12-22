"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { demoClient as client } from "./demo-client";
import { atTheStart, withoutAdded } from "./history";
import { createInitialRunState, reduceEvents, type RunState } from "./reducer";
import { RunStream, type StreamStatus } from "./stream";
import type { Run, Step } from "./types";

export interface LiveRun {
  start: { run: Run; steps: Step[] }; // the state before the first event, for replay
  state: RunState;
  outputs: Record<string, unknown>; // by step id; events do not carry outputs
}

/** Loads a run and keeps it up to date until it finishes. */
export function useRun(runId: string) {
  const [live, setLive] = useState<LiveRun | null>(null);
  const [status, setStatus] = useState<StreamStatus>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const outputRequest = useRef(0);

  useEffect(() => {
    let active = true;
    let stream: RunStream | null = null;

    const loadOutputs = async () => {
      const request = ++outputRequest.current;
      try {
        const steps = await client.getSteps(runId);
        if (!active || request !== outputRequest.current) return; // a newer answer is on its way
        const outputs = Object.fromEntries(steps.map((s) => [s.id, s.output]));
        setLive((l) => l && { ...l, outputs });
      } catch {
        // Only the output is missing. The next step that succeeds asks again.
      }
    };

    (async () => {
      try {
        const [run, steps] = await Promise.all([client.getRun(runId), client.getSteps(runId)]);
        if (!active) return;
        let start = atTheStart(run, steps);
        const outputs = Object.fromEntries(steps.map((s) => [s.id, s.output]));
        // Shown once the first events are in, so a finished run never flashes as queued.
        let state = createInitialRunState(start.run, start.steps);
        stream = new RunStream(client, runId, (events) => {
          start = { run: start.run, steps: withoutAdded(start.steps, events) };
          state = reduceEvents(state, events);
          const next = { start, state };
          setLive((l) => ({ ...next, outputs: l?.outputs ?? outputs }));
          if (events.some((e) => e.type === "step_succeeded")) void loadOutputs();
        }, setStatus);
        await stream.start();
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : "The run could not be loaded.");
      }
    })();

    return () => {
      active = false;
      stream?.stop();
      setLive(null);
      setError(null);
    };
  }, [runId, round]);

  const reload = useCallback(() => setRound((r) => r + 1), []);
  return { live, status, error, reload };
}

/** The current time, updated every `everyMs`. */
export function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}
