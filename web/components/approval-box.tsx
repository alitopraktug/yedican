"use client";

import { type FormEvent, useEffect, useState } from "react";
import { clock, duration } from "@/lib/format";
import type { Step } from "@/lib/types";
import { useNow } from "@/lib/use-run";
import { usePanel } from "./panel";
import { Value } from "./value";

const NAME_KEY = "operator";

export function ApprovalBox({ step }: { step: Step }) {
  const { client } = usePanel();
  const approval = step.approval!;
  const [name, setName] = useState("");
  const [reason, setReason] = useState("");
  const [choice, setChoice] = useState<"approve" | "reject" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = useNow(1000);
  const left = approval.expires_at ? Date.parse(approval.expires_at) - now : null;

  useEffect(() => {
    try {
      setName(localStorage.getItem(NAME_KEY) ?? "");
    } catch {
      // Storage is blocked: the name has to be typed.
    }
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (choice === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      localStorage.setItem(NAME_KEY, name.trim());
    } catch {
      // see above
    }
    try {
      await client.decide(step.id, {
        decision: choice, decided_by: name.trim(), reason: reason.trim() || undefined,
      });
      // The box goes away when the event arrives.
    } catch (err) {
      setError(err instanceof Error ? err.message : "The decision could not be sent.");
      setBusy(false);
    }
  }

  return (
    <section className="approval" aria-labelledby="approval-title">
      <div className="approval-text">
        <h2 id="approval-title">{approval.summary}</h2>
        <p>
          <span className={`risk ${approval.risk}`}>{approval.risk} risk</span>
          {left !== null && approval.expires_at && (
            <span title={`Expires at ${clock(approval.expires_at)}`}>
              {left > 0 ? <>The run fails in <b className="mono">{duration(left)}</b> without an answer</> : "Time is up"}
            </span>
          )}
        </p>
        <p className="quiet"><span className="mono">{step.name}</span> will run with this input:</p>
        <Value value={step.input} />
      </div>

      <form onSubmit={(e) => void submit(e)}>
        {choice === null ? (
          <div className="choices">
            <button type="button" className="primary" onClick={() => setChoice("approve")}>Approve…</button>
            <button type="button" onClick={() => setChoice("reject")}>Reject…</button>
          </div>
        ) : (
          <>
            <label>
              Your name
              <input autoFocus={!name} required maxLength={100} pattern=".*\S.*" value={name} autoComplete="name"
                onChange={(e) => setName(e.target.value)} />
            </label>
            <label>
              {choice === "approve" ? "Reason (optional)" : "Reason"}
              <textarea autoFocus={Boolean(name)} rows={2} maxLength={1000} value={reason}
                required={choice === "reject"} onChange={(e) => setReason(e.target.value)} />
            </label>
            <div className="choices">
              <button className={choice === "approve" ? "primary" : "danger"}
                disabled={busy || !name.trim() || (choice === "reject" && !reason.trim())}>
                {choice === "approve" ? `Approve ${step.name}` : `Reject ${step.name}`}
              </button>
              <button type="button" disabled={busy} onClick={() => setChoice(null)}>Back</button>
            </div>
            <p className="quiet">
              {choice === "approve" ? "The run continues right away." : "The run ends as failed."}
              {" "}Your name is recorded, not verified.
            </p>
          </>
        )}
        {error && <p role="alert" className="notice bad">{error}</p>}
      </form>
    </section>
  );
}
