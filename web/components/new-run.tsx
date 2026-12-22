"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useState } from "react";
import type { NewRunBody } from "@/lib/types";
import { usePanel } from "./panel";

const STEPS = `[
  { "kind": "tool", "name": "work", "cost": 1, "input": { "say": "Orders read" } },
  { "kind": "tool", "name": "work", "cost": 1, "input": { "say": "Invoices sent" },
    "approval": { "risk": "medium", "summary": "Send 12 invoices", "timeout_s": 600 } }
]`;

export function NewRun() {
  const { client } = usePanel();
  const router = useRouter();
  const [mode, setMode] = useState<"goal" | "steps">("goal");
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [steps, setSteps] = useState(STEPS);
  const [limit, setLimit] = useState("20");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    let list: unknown;
    try {
      list = mode === "goal" ? [{ kind: "llm", name: "agent", cost: 1, input: { goal: goal.trim() } }] : JSON.parse(steps);
    } catch (err) {
      return setError(`The steps are not valid JSON. ${err instanceof Error ? err.message : ""}`);
    }
    setBusy(true);
    try {
      const body = { name: name.trim(), cost_limit: limit.trim() === "" ? null : Number(limit), steps: list };
      const run = await client.createRun!(body as NewRunBody); // the API checks the steps and says what is wrong
      router.push(`/runs/${encodeURIComponent(run.id)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "The run could not be started.");
      setBusy(false);
    }
  }

  return (
    <>
      <Link href="/" className="up">All runs</Link>
      <h1>New run</h1>
      <form className="panel form" onSubmit={(e) => void submit(e)}>
        <fieldset className="modes">
          <legend>What should happen?</legend>
          <label><input type="radio" name="mode" checked={mode === "goal"} onChange={() => setMode("goal")} />
            An agent works on a goal</label>
          <label><input type="radio" name="mode" checked={mode === "steps"} onChange={() => setMode("steps")} />
            I list the steps</label>
        </fieldset>
        <label>Name of the run
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} required pattern=".*\S.*" autoComplete="off" />
        </label>
        {mode === "goal" ? (
          <label>Goal
            <textarea value={goal} onChange={(e) => setGoal(e.target.value)} rows={3} required aria-describedby="goal-help"
              placeholder="Add up the amounts in sales.csv for each region and save the totals as report.md." />
            <span id="goal-help" className="quiet">The agent can read the files in its workspace, calculate with Python and,
              after you agree, save files.</span>
          </label>
        ) : (
          <label>Steps
            <textarea value={steps} onChange={(e) => setSteps(e.target.value)} rows={9} required className="mono" spellCheck={false}
              aria-describedby="steps-help" />
            <span id="steps-help" className="quiet">A list as in docs/API.md. The workers need a handler with the name of each
              step.</span>
          </label>
        )}
        <label className="short">Cost limit
          <input type="number" min={0} step="any" value={limit} onChange={(e) => setLimit(e.target.value)} aria-describedby="limit-help" />
          <span id="limit-help" className="quiet">{mode === "goal" ? "Each decision of the agent costs 1. " : ""}Empty means no limit.</span>
        </label>
        {error && <p role="alert" className="notice bad">{error}</p>}
        <div className="choices">
          <button type="submit" className="primary" disabled={busy}>{busy ? "Starting…" : "Start the run"}</button>
        </div>
      </form>
    </>
  );
}
