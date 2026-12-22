import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createDemoClient, RECORDINGS } from "./demo-client.ts";
import { atTheStart, buildMap, describeEvent, describeRun, withoutAdded } from "./history.ts";
import { createInitialRunState, reduceEvents } from "./reducer.ts";
import { RunStream } from "./stream.ts";
import type { RunEvent } from "./types.ts";

const recording = (name: string) => RECORDINGS.find((r) => r.scenario === name)!;
const waiting = recording("waiting_approval");

test("the recorded runs are the ones the engine tests check", () => {
  const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  assert.deepEqual(read("./runs.json"), read("../../docs/examples/runs.json"));
});

test("a run can be rebuilt from its current state and its events", () => {
  for (const { scenario, events, final } of RECORDINGS) {
    const start = atTheStart(final.run, withoutAdded(final.steps, events));
    const state = reduceEvents(createInitialRunState(start.run, start.steps), events);
    assert.equal(state.run.status, final.run.status, scenario);
    assert.equal(state.run.cost_used, final.run.cost_used, scenario);
    assert.deepEqual(state.steps.map((s) => s.status), final.steps.map((s) => s.status), scenario);
  }
});

test("steps that an agent adds appear when it adds them, also if they were loaded before", () => {
  const { events, initial, final } = recording("scripted_agent_writes_a_report");
  const before = events.findIndex((e) => e.type === "steps_added");
  for (const steps of [initial.steps, atTheStart(final.run, withoutAdded(final.steps, events)).steps]) {
    assert.equal(steps.length, 1);
    const early = reduceEvents(createInitialRunState(initial.run, steps), events.slice(0, before));
    assert.equal(early.steps.length, 1);
    const later = reduceEvents(early, events.slice(before, before + 1));
    assert.deepEqual(later.steps.map((s) => s.name), ["agent", "read_file", "agent"]);
  }
  const all = reduceEvents(createInitialRunState(initial.run, atTheStart(final.run, final.steps).steps), events);
  assert.deepEqual(all.steps.map((s) => s.id), final.steps.map((s) => s.id));
});

test("the map shows who held the run and where a worker was lost", () => {
  const { events, final } = recording("worker_lost_and_resumed");
  const map = buildMap(events);
  assert.deepEqual(map.workers, ["worker-a", "worker-b"]);
  assert.deepEqual(map.holders.map((h) => [h.worker, h.from, h.to, h.end]),
    [["worker-a", 2, 6, "lost"], ["worker-b", 7, 12, "succeeded"]]);
  assert.deepEqual(map.steps[final.steps[1]!.id]!.map((s) => [s.worker, s.from, s.to, s.end]),
    [["worker-a", 5, 6, "lost"], ["worker-b", 8, 9, "succeeded"]]);
});

test("nothing on the map of a finished run stays open", () => {
  for (const { scenario, events, final } of RECORDINGS) {
    if (!final.run.finished_at) continue;
    const map = buildMap(events);
    for (const segment of [...map.holders, ...Object.values(map.steps).flat()]) {
      assert.notEqual(segment.end, "open", scenario);
      assert.ok(segment.from <= segment.to && segment.to <= map.length, scenario);
    }
  }
});

test("every event and every run has a readable description", () => {
  for (const { events, final } of RECORDINGS) {
    const texts = events.map((e) => describeEvent(e, final.steps));
    texts.push(describeRun(final.run, final.steps, events));
    for (const text of texts) assert.doesNotMatch(text, /undefined|null|_queued|\[object/);
  }
  const lost = recording("worker_lost_and_resumed");
  assert.equal(describeRun(lost.final.run, lost.final.steps, lost.events),
    "All steps finished, although 1 worker was lost on the way. Only delete_files had to run again.");
});

function follow(client: ReturnType<typeof createDemoClient>): Promise<RunEvent[]> {
  const seen: RunEvent[] = [];
  return new Promise((resolve) => {
    const stream = new RunStream(client, waiting.initial.run.id, (e) => seen.push(...e),
      (s) => s === "finished" && resolve(seen), () => 1);
    void stream.start();
  });
}

test("a run that was handed over shows where, without a lost worker", () => {
  const map = buildMap(recording("handed_over").events);
  assert.deepEqual(map.holders.map((h) => [h.worker, h.end]), [["worker-a", "succeeded"], ["worker-b", "succeeded"]]);
  assert.equal(map.holders[1]!.from, map.holders[0]!.to + 1);
});

for (const [decision, scenario] of [["approve", "approved"], ["reject", "rejected"]] as const) {
  test(`after "${decision}" the demo goes on like the real engine, also across a lost connection`, async () => {
    const client = createDemoClient(4);
    const history = follow(client);
    const step = waiting.initial.steps[1]!.id;
    await new Promise((r) => setTimeout(r, 5));
    await client.decide(step, { decision, decided_by: "me", reason: "because" });
    client.dropConnections();
    const events = await history;
    const expected = recording(scenario);
    assert.deepEqual(events.map((e) => e.type), expected.events.map((e) => e.type));
    const run = await client.getRun(waiting.initial.run.id);
    assert.equal(run.status, expected.final.run.status);
    assert.equal(run.cost_used, expected.final.run.cost_used);
    const steps = await client.getSteps(run.id);
    assert.deepEqual(steps.map((s) => [s.status, s.output]), expected.final.steps.map((s) => [s.status, s.output]));
    assert.equal(steps[1]!.approval!.decided_by, "me");
    await assert.rejects(client.decide(step, { decision: "approve", decided_by: "me" }), /already decided/);
  });
}

test("a run that is cancelled while it works stops before the next step", async () => {
  const client = createDemoClient(4);
  const history = follow(client);
  await client.decide(waiting.initial.steps[1]!.id, { decision: "approve", decided_by: "me" });
  await client.cancelRun(waiting.initial.run.id);
  const types = (await history).map((e) => e.type);
  assert.deepEqual(types.slice(5), ["approval_resolved", "run_resumed", "run_finished"]);
});

test("an approval nobody answered expires", async () => {
  const client = createDemoClient(4, Date.now() - 60 * 60_000);
  const events = await follow(client);
  assert.deepEqual(events.map((e) => e.type), recording("expired").events.map((e) => e.type));
});

test("pages list every run once, newest first", async () => {
  const client = createDemoClient();
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await client.listRuns(4, cursor);
    seen.push(...page.items.map((r) => r.created_at));
    cursor = page.next_cursor;
  } while (cursor);
  assert.equal(seen.length, RECORDINGS.length);
  assert.deepEqual(seen, [...seen].sort().reverse());
});
