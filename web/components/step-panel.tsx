import { clock, duration } from "@/lib/format";
import type { Step } from "@/lib/types";
import { Status } from "./status";
import { Value } from "./value";

export function StepPanel({ step, output }: { step: Step; output: unknown }) {
  const { approval, error } = step;
  const facts: [string, string][] = [
    ["Kind", step.kind],
    ["Attempts", String(step.attempt)],
    [step.status === "running" ? "Worker" : "Last worker", step.worker_id ?? "none"],
    ["Cost per attempt", String(step.cost)],
  ];
  if (step.started_at && step.finished_at) {
    facts.push(["Last attempt took", duration(Date.parse(step.finished_at) - Date.parse(step.started_at))]);
  }

  return (
    <section className="panel" aria-labelledby="step-title">
      <div className="panel-head">
        <h2 id="step-title">Step {step.index + 1}: {step.name}</h2>
        <Status status={step.status} />
      </div>
      <dl className="facts">
        {facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
      </dl>
      {error && <p className="notice bad"><b>{error.code}</b> {error.message}</p>}
      {approval?.decision && (
        <p className="notice">
          {approval.decision === "expired" ? "Nobody decided in time." : (
            <>
              <b>{approval.decided_by}</b> {approval.decision === "approve" ? "approved" : "rejected"} this
              {approval.decided_at && ` at ${clock(approval.decided_at)}`}
              {approval.reason && <>: “{approval.reason}”</>}
            </>
          )}
        </p>
      )}
      <h3>Input</h3>
      <Value value={step.input} />
      <h3>Output</h3>
      {step.status === "succeeded"
        ? (output === undefined ? <p className="quiet">Loading…</p> : <Value value={output} />)
        : <p className="quiet">None at this point.</p>}
      <h3>Idempotency key</h3>
      <p className="mono wrap">{step.idempotency_key}</p>
      <p className="quiet">The same for every attempt, so the target can ignore a repeat.</p>
    </section>
  );
}
