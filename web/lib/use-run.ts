"use client";

import { useCallback, useEffect, useState } from "react";
import type { Client } from "./client";
import { atTheStart, withoutAdded } from "./history";
import { createInitialRunState, reduceEvents, type RunState } from "./reducer";
import { RunStream, type StreamStatus } from "./stream";
import type { Run, Step } from "./types";

export interface LiveRun {
  start: { run: Run; steps: Step[] }; // the state before the first event, for replay
  state: RunState;
  outputs: Record<string, unknown>; // of the steps that succeeded, by id; events do not carry outputs
}

const RETRY_MS = 2000;

const outputsOf = (steps: Step[]) =>
  Object.fromEntries(steps.filter((s) => s.status === "succeeded").map((s) => [s.id, s.output]));

/** Loads a run and keeps it up to date until it finishes. */
export function useRun(client: Client, runId: string) {
  const [live, setLive] = useState<LiveRun | null>(null);
  const [status, setStatus] = useState<StreamStatus>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [round, setRound] = useState(0);

  useEffect(() => {
    let active = true;
    let stream: RunStream | null = null;

    let wanted = false;
    let loading = false;
    const loadOutputs = async () => {
      wanted = true;
      if (loading) return; // the loop below asks once more
      loading = true;
      while (wanted && active) {
        wanted = false;
        try {
          const outputs = outputsOf(await client.getSteps(runId));
          if (active) setLive((l) => l && { ...l, outputs });
        } catch {
          wanted = true;
          await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
        }
      }
      loading = false;
    };

    (async () => {
      try {
        const [run, steps] = await Promise.all([client.getRun(runId), client.getSteps(runId)]);
        if (!active) return;
        let start = atTheStart(run, steps);
        const outputs = outputsOf(steps);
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
  }, [client, runId, round]);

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
