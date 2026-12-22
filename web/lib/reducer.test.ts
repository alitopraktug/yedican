import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createInitialRunState, reduceEvent, reduceEvents } from "./reducer.ts";
import type { Recording } from "./demo-client.ts";
import type { Run, RunEvent, Step } from "./types.ts";

function makeBase(): { run: Run; steps: Step[] } {
  const run: Run = {
    id: "run_test",
    name: "Test Run",
    status: "queued",
    created_at: "2026-12-22T10:00:00.000Z",
    started_at: null,
    finished_at: null,
    worker_id: null,
    attempt: 0,
    cost_used: 0,
    cost_limit: 50,
    last_seq: 0,
    error: null,
  };
  const steps: Step[] = [
    {
      id: "step_0",
      run_id: "run_test",
      index: 0,
      kind: "code",
      name: "do_work",
      status: "pending",
      attempt: 0,
      worker_id: null,
      started_at: null,
      finished_at: null,
      input: {},
      output: null,
      error: null,
      cost: 5,
      idempotency_key: "idem_0",
      approval: null,
    },
  ];
  return { run, steps };
}

function ev(seq: number, type: RunEvent["type"], step_id: string | null, data: object): RunEvent {
  return {
    seq,
    run_id: "run_test",
    step_id,
    type,
    at: `2026-12-22T10:00:${String(seq).padStart(2, "0")}.000Z`,
    data: data as RunEvent["data"],
  };
}

test("ignores duplicate and stale events (seq <= lastSeq)", () => {
  const { run, steps } = makeBase();
  let state = createInitialRunState(run, steps);

  state = reduceEvent(state, ev(1, "run_queued", null, {}));
  state = reduceEvent(state, ev(1, "run_queued", null, {}));
  state = reduceEvent(state, ev(2, "run_started", null, { worker_id: "worker-a" }));
  state = reduceEvent(state, ev(1, "run_queued", null, {}));

  assert.equal(state.lastSeq, 2);
  assert.equal(state.events.length, 2);
  assert.equal(state.run.worker_id, "worker-a");
});

test("detects gaps and drains buffered events once missing events arrive", () => {
  const { run, steps } = makeBase();
  let state = createInitialRunState(run, steps);

  state = reduceEvent(state, ev(1, "run_queued", null, {}));
  state = reduceEvent(state, ev(3, "step_started", "step_0", { worker_id: "worker-a", attempt: 1 }));

  assert.equal(state.lastSeq, 1);
  assert.equal(state.pendingGapFrom, 1);
  assert.equal(state.events.length, 1);

  state = reduceEvent(state, ev(2, "run_started", null, { worker_id: "worker-a" }));

  assert.equal(state.lastSeq, 3);
  assert.equal(state.pendingGapFrom, null);
  assert.deepEqual(
    state.events.map((e) => e.seq),
    [1, 2, 3]
  );
  assert.equal(state.steps[0]!.status, "running");
  assert.equal(state.run.cost_used, 5);
});

test("handles out-of-order events deterministically", () => {
  const { run, steps } = makeBase();
  let state = createInitialRunState(run, steps);

  const shuffled = [
    ev(4, "step_succeeded", "step_0", { cost: 5, cost_used: 5 }),
    ev(2, "run_started", null, { worker_id: "worker-a" }),
    ev(5, "run_finished", null, { status: "succeeded", error: null }),
    ev(1, "run_queued", null, {}),
    ev(3, "step_started", "step_0", { worker_id: "worker-a", attempt: 1 }),
  ];

  state = reduceEvents(state, shuffled);

  assert.equal(state.lastSeq, 5);
  assert.equal(state.pendingGapFrom, null);
  assert.equal(state.run.status, "succeeded");
  assert.equal(state.run.cost_used, 5);
  assert.deepEqual(
    state.events.map((e) => e.seq),
    [1, 2, 3, 4, 5]
  );
});

test("records worker lost (step_id null) and resumed handover", () => {
  const { run, steps } = makeBase();
  let state = createInitialRunState(run, steps);

  state = reduceEvents(state, [
    ev(1, "run_queued", null, {}),
    ev(2, "run_started", null, { worker_id: "worker-a" }),
    ev(3, "step_started", "step_0", { worker_id: "worker-a", attempt: 1 }),
    ev(4, "worker_lost", null, { worker_id: "worker-a" }),
    ev(5, "run_resumed", null, { worker_id: "worker-b", attempt: 2, from_index: 0 }),
    ev(6, "step_started", "step_0", { worker_id: "worker-b", attempt: 2 }),
  ]);

  assert.equal(state.run.worker_id, "worker-b");
  assert.equal(state.run.attempt, 2);
  assert.equal(state.run.cost_used, 10);
  assert.equal(state.steps[0]!.worker_id, "worker-b");
  assert.equal(state.steps[0]!.attempt, 2);
  assert.equal(state.handovers.length, 1);
  assert.equal(state.handovers[0]!.lost_worker_id, "worker-a");
  assert.equal(state.handovers[0]!.resumed_worker_id, "worker-b");
  assert.equal(state.handovers[0]!.from_index, 0);
});

test("replays every recorded scenario in runs.json and matches final", () => {
  const raw = readFileSync(new URL("./runs.json", import.meta.url), "utf8");
  const scenarios = JSON.parse(raw) as Recording[];

  assert.ok(scenarios.length > 0, "runs.json must contain at least one scenario");

  for (const scenario of scenarios) {
    const label = scenario.scenario;
    const initial = createInitialRunState(scenario.initial.run, scenario.initial.steps);
    const replayed = reduceEvents(initial, scenario.events);

    assert.equal(replayed.run.status, scenario.final.run.status, `${label}: run.status`);
    assert.equal(replayed.run.worker_id, scenario.final.run.worker_id, `${label}: run.worker_id`);
    assert.equal(replayed.run.attempt, scenario.final.run.attempt, `${label}: run.attempt`);
    assert.equal(replayed.run.cost_used, scenario.final.run.cost_used, `${label}: run.cost_used`);
    assert.equal(replayed.run.last_seq, scenario.final.run.last_seq, `${label}: run.last_seq`);
    assert.deepEqual(replayed.run.error, scenario.final.run.error, `${label}: run.error`);

    const expectedSteps = [...scenario.final.steps].sort((a, b) => a.index - b.index);
    assert.equal(replayed.steps.length, expectedSteps.length, `${label}: steps length`);

    for (let i = 0; i < expectedSteps.length; i++) {
      const actual = replayed.steps[i]!;
      const expected = expectedSteps[i]!;
      assert.equal(actual.status, expected.status, `${label}: step[${i}].status`);
      assert.equal(actual.worker_id, expected.worker_id, `${label}: step[${i}].worker_id`);
      assert.equal(actual.attempt, expected.attempt, `${label}: step[${i}].attempt`);
      assert.deepEqual(actual.error, expected.error, `${label}: step[${i}].error`);
    }
  }
});
