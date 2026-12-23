import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { WORDS } from "./experiment-words.ts";
import { RESCUES, saving, timeline, until } from "./rescue.ts";

const [whole, ...killed] = RESCUES.map(timeline);

test("the copy of the recording is the one of the engine", () => {
  const engine = JSON.parse(readFileSync(new URL("../../docs/examples/rescue.json", import.meta.url), "utf8"));
  assert.deepEqual(engine.runs, RESCUES);
});

test("there is one run without a crash and one for each step that was killed", () => {
  assert.deepEqual(RESCUES.map((r) => r.killed_in), [null, ...whole!.steps.map((s) => s.index)]);
  assert.ok(whole!.bars.every((b) => b.end === "done" && b.worker !== "worker-b"));
  for (const r of RESCUES) assert.equal(r.final.run.status, "succeeded");
});

test("every recording took the same way as the one without a crash", () => {
  // The page switches from one to another in the middle, so the finished steps must look the same in both.
  for (const line of killed) {
    assert.deepEqual(line.steps.map(WORDS.en.step), whole!.steps.map(WORDS.en.step));
    for (const bar of line.bars.filter((b) => b.to < line.killedAt!)) {
      const same = whole!.bars.find((b) => b.step === bar.step && b.worker === bar.worker)!;
      assert.ok(Math.abs(bar.from - same.from) < 1500 && Math.abs(bar.to - same.to) < 1500,
        `step ${bar.step}: ${bar.from}-${bar.to}, without a crash ${same.from}-${same.to}`);
    }
  }
});

test("only the killed step has two bars, and the second worker starts after the first is dead", () => {
  killed.forEach((line, step) => {
    const work = line.bars.filter((b) => b.worker !== null);
    const twice = line.steps.filter((s) => work.filter((b) => b.step === s.index).length > 1).map((s) => s.index);
    assert.deepEqual(twice, [step]);
    const [first, second] = work.filter((b) => b.step === step);
    assert.deepEqual([first!.worker, first!.end, second!.worker, second!.end], ["worker-a", "killed", "worker-b", "done"]);
    assert.ok(line.killedAt! <= line.noticedAt! && line.noticedAt! <= second!.from);
    assert.ok(line.noticedAt! - line.killedAt! < 16_000, "noticed within the lease of 15 seconds");
  });
});

test("bars grow with the time and never show the future", () => {
  const line = killed[3]!;
  for (let ms = 0; ms <= line.length; ms += 500) {
    const bars = until(line, ms);
    assert.ok(bars.every((b) => b.from <= ms && b.to <= ms));
    assert.ok(bars.filter((b) => b.end === "open").length <= 1);
  }
  assert.deepEqual(until(line, line.length), line.bars);
});

test("what is saved are the steps that finished before the crash", () => {
  const savings = killed.map((line) => saving(line, whole!));
  assert.deepEqual(savings.map((s) => s.kept), killed.map((_, step) => step));
  assert.equal(savings[0]!.tokens, 0);
  savings.forEach(({ ms }, step) => { // the recordings differ by some milliseconds
    const before = whole!.bars.filter((b) => b.worker !== null && b.step < step).reduce((sum, b) => sum + b.to - b.from, 0);
    assert.ok(Math.abs(ms - before) < 1500, `step ${step}: ${ms} saved, ${before} without a crash`);
  });
  assert.ok(savings.at(-1)!.tokens > 1000);
});
