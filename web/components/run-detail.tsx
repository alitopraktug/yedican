"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StatusBadge } from "@/components/status-badge";
import { apiClient } from "@/lib/api";
import {
  createInitialRunState,
  reduceEvent,
  replayToSeq,
  type RunState,
} from "@/lib/reducer";
import { startRunStream } from "@/lib/stream";
import type { Run, Step } from "@/lib/types";

const OPERATOR_STORAGE_KEY = "yedican_operator_name";

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function RunDetail({ runId }: { runId: string }) {
  const [baseRun, setBaseRun] = useState<Run | null>(null);
  const [baseSteps, setBaseSteps] = useState<Step[]>([]);
  const [liveState, setLiveState] = useState<RunState | null>(null);
  const [stepOutputs, setStepOutputs] = useState<Record<string, unknown>>({});

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [connStatus, setConnStatus] = useState<"connected" | "reconnecting" | "disconnected">(
    "disconnected"
  );

  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [replaySeq, setReplaySeq] = useState<number | null>(null);

  const [operatorName, setOperatorName] = useState("");
  const [confirmApproveStepId, setConfirmApproveStepId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // Kept strictly outside React setState updaters to avoid stale/gap races.
  const stateRef = useRef<RunState | null>(null);
  const lastSeqRef = useRef(0);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(OPERATOR_STORAGE_KEY);
      if (saved) setOperatorName(saved);
    } catch {
      // Ignore storage access errors.
    }
  }, []);

  const updateOperatorName = (value: string) => {
    setOperatorName(value);
    try {
      window.localStorage.setItem(OPERATOR_STORAGE_KEY, value);
    } catch {
      // Ignore storage access errors.
    }
  };

  const refetchSteps = useCallback(async () => {
    try {
      const freshSteps = await apiClient.getSteps(runId);
      const outputs: Record<string, unknown> = {};
      for (const s of freshSteps) {
        if (s.output !== null) outputs[s.id] = s.output;
      }
      setStepOutputs(outputs);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to refresh step outputs.");
    }
  }, [runId]);

  const applyEventSync = useCallback(
    (event: Parameters<typeof reduceEvent>[1]) => {
      if (!stateRef.current) return;
      const next = reduceEvent(stateRef.current, event);
      stateRef.current = next;
      lastSeqRef.current = next.lastSeq;
      setLiveState(next);
      if (event.type === "step_succeeded") {
        void refetchSteps();
      }
    },
    [refetchSteps]
  );

  useEffect(() => {
    let active = true;
    let stopStream: (() => void) | null = null;

    async function load() {
      setLoading(true);
      setError(null);
      try {
        const [run, steps, evRes] = await Promise.all([
          apiClient.getRun(runId),
          apiClient.getSteps(runId),
          apiClient.getEvents(runId, 0, 500),
        ]);
        if (!active) return;

        const initialOutputs: Record<string, unknown> = {};
        for (const s of steps) {
          if (s.output !== null) initialOutputs[s.id] = s.output;
        }
        setStepOutputs(initialOutputs);

        // Reset base steps to pending and clear output so replay starts cleanly at seq 0.
        const initialSteps: Step[] = steps.map((s) => ({
          ...s,
          status: "pending",
          attempt: 0,
          worker_id: null,
          started_at: null,
          finished_at: null,
          output: null,
          error: null,
          approval: s.approval
            ? {
                ...s.approval,
                decision: null,
                decided_by: null,
                decided_at: null,
                reason: null,
              }
            : null,
        }));
        const initialRun: Run = {
          ...run,
          status: "queued",
          started_at: null,
          finished_at: null,
          worker_id: null,
          attempt: 0,
          cost_used: 0,
          last_seq: 0,
          error: null,
        };

        setBaseRun(initialRun);
        setBaseSteps(initialSteps);
        setSelectedStepId(initialSteps[0]?.id ?? null);

        let state = createInitialRunState(initialRun, initialSteps);
        for (const ev of evRes.items) {
          state = reduceEvent(state, ev);
        }
        stateRef.current = state;
        lastSeqRef.current = state.lastSeq;
        setLiveState(state);

        const stream = startRunStream({
          client: apiClient,
          runId,
          getLastSeq: () => lastSeqRef.current,
          onStatusChange: setConnStatus,
          onError: (err) => {
            setActionError(err instanceof Error ? err.message : "Stream error.");
          },
          onEvent: (event) => {
            applyEventSync(event);
          },
        });
        stopStream = stream.stop;
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Failed to load run.");
      } finally {
        if (active) setLoading(false);
      }
    }

    void load();
    return () => {
      active = false;
      stopStream?.();
    };
  }, [runId, applyEventSync]);

  const isReplaying = replaySeq !== null;

  const displayedState = useMemo(() => {
    if (!liveState || !baseRun) return null;
    if (replaySeq === null) return liveState;
    return replayToSeq(baseRun, baseSteps, liveState.events, replaySeq);
  }, [liveState, baseRun, baseSteps, replaySeq]);

  const selectedStep = useMemo(() => {
    if (!displayedState) return null;
    return (
      displayedState.steps.find((s) => s.id === selectedStepId) ??
      displayedState.steps[0] ??
      null
    );
  }, [displayedState, selectedStepId]);

  const selectedStepSucceededInView = useMemo(() => {
    if (!displayedState || !selectedStep) return false;
    return displayedState.events.some(
      (e) => e.type === "step_succeeded" && e.step_id === selectedStep.id
    );
  }, [displayedState, selectedStep]);

  const displayedOutput =
    selectedStep && selectedStepSucceededInView
      ? (stepOutputs[selectedStep.id] ?? selectedStep.output)
      : null;

  const canCancel =
    !isReplaying &&
    displayedState !== null &&
    (displayedState.run.status === "queued" ||
      displayedState.run.status === "running" ||
      displayedState.run.status === "waiting_approval");

  async function handleCancel() {
    if (!canCancel || submitting) return;
    setSubmitting(true);
    setActionError(null);
    try {
      await apiClient.cancelRun(runId);
      const evRes = await apiClient.getEvents(runId, lastSeqRef.current, 500);
      for (const ev of evRes.items) applyEventSync(ev);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to cancel run.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleApproval(stepId: string, decision: "approve" | "reject") {
    if (isReplaying || submitting) return;
    const trimmedName = operatorName.trim();
    if (!trimmedName) {
      setActionError("Please enter your operator name (for decided_by).");
      return;
    }
    if (decision === "reject" && !rejectReason.trim()) {
      setActionError("A reason is required to reject.");
      return;
    }
    setSubmitting(true);
    setActionError(null);
    try {
      await apiClient.submitApproval(stepId, {
        decision,
        decided_by: trimmedName,
        reason: decision === "reject" ? rejectReason.trim() : undefined,
      });
      setConfirmApproveStepId(null);
      setRejectReason("");
      const evRes = await apiClient.getEvents(runId, lastSeqRef.current, 500);
      for (const ev of evRes.items) applyEventSync(ev);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to submit approval.");
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <div className="rounded border border-slate-200 bg-white p-6 text-sm text-slate-600">
        Loading run details...
      </div>
    );
  }

  if (error || !displayedState || !liveState) {
    return (
      <div className="space-y-3">
        <div role="alert" className="rounded border border-rose-300 bg-rose-50 p-4 text-sm text-rose-900">
          {error ?? "Run not found."}
        </div>
        <Link href="/" className="text-sm font-medium text-slate-800 underline">
          Back to runs
        </Link>
      </div>
    );
  }

  const maxSeq = liveState.lastSeq;
  const costLimitText =
    displayedState.run.cost_limit === null ? "unlimited" : String(displayedState.run.cost_limit);

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="rounded border border-slate-200 bg-white p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <Link href="/" className="text-xs font-medium text-slate-500 hover:text-slate-900">
              ← Back to runs
            </Link>
            <h1 className="text-lg font-semibold text-slate-900">{displayedState.run.name}</h1>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs text-slate-600">
              <span>{displayedState.run.id}</span>
              <span>worker: {displayedState.run.worker_id ?? "—"}</span>
              <span>attempt: {displayedState.run.attempt}</span>
              <span>
                cost: {displayedState.run.cost_used} / {costLimitText}
              </span>
              <span>last_seq: {displayedState.lastSeq}</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={displayedState.run.status} />
            <span
              className={`rounded border px-2 py-0.5 text-xs font-medium ${
                connStatus === "connected"
                  ? "border-emerald-300 bg-emerald-50 text-emerald-900"
                  : connStatus === "reconnecting"
                  ? "border-amber-300 bg-amber-50 text-amber-900"
                  : "border-slate-300 bg-slate-100 text-slate-700"
              }`}
            >
              Stream: {connStatus}
            </span>
            {apiClient.simulateDisconnect && connStatus === "connected" && (
              <button
                type="button"
                onClick={() => apiClient.simulateDisconnect?.(runId)}
                className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Simulate disconnect
              </button>
            )}
            {canCancel && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleCancel()}
                className="rounded border border-rose-300 bg-white px-3 py-1 text-xs font-medium text-rose-800 hover:bg-rose-50 disabled:opacity-50"
              >
                Cancel run
              </button>
            )}
          </div>
        </div>

        {displayedState.run.error && (
          <div className="mt-3 rounded border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900">
            <span className="font-mono font-semibold">{displayedState.run.error.code}</span>:{" "}
            {displayedState.run.error.message}
          </div>
        )}

        {connStatus === "disconnected" && (
          <div className="mt-3 rounded border border-slate-300 bg-slate-100 px-3 py-2 text-xs text-slate-700">
            Live stream is disconnected. Showing last received state.
          </div>
        )}
      </div>

      {actionError && (
        <div role="alert" className="rounded border border-rose-300 bg-rose-50 p-3 text-sm text-rose-900">
          {actionError}
        </div>
      )}

      {/* Replay scrubber */}
      <section aria-labelledby="replay-heading" className="rounded border border-slate-200 bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 id="replay-heading" className="text-xs font-semibold uppercase tracking-wide text-slate-700">
              Replay
            </h2>
            <span className="font-mono text-xs text-slate-600">
              seq {replaySeq ?? maxSeq} / {maxSeq}
            </span>
            {isReplaying && (
              <span className="rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-xs font-medium text-amber-900">
                Historical view (actions disabled)
              </span>
            )}
          </div>
          {isReplaying && (
            <button
              type="button"
              onClick={() => setReplaySeq(null)}
              className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-50"
            >
              Return to live
            </button>
          )}
        </div>
        <div className="mt-3 flex items-center gap-2">
          <button
            type="button"
            disabled={maxSeq === 0}
            onClick={() => setReplaySeq((prev) => Math.max(1, (prev ?? maxSeq) - 1))}
            className="rounded border border-slate-300 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
          >
            Prev
          </button>
          <input
            type="range"
            aria-label="Replay event sequence"
            min={0}
            max={Math.max(maxSeq, 1)}
            value={replaySeq ?? maxSeq}
            onChange={(e) => {
              const val = Number(e.target.value);
              setReplaySeq(val >= maxSeq ? null : val);
            }}
            className="w-full accent-slate-900"
          />
          <button
            type="button"
            disabled={maxSeq === 0 || !isReplaying}
            onClick={() =>
              setReplaySeq((prev) => {
                if (prev === null) return null;
                return prev + 1 >= maxSeq ? null : prev + 1;
              })
            }
            className="rounded border border-slate-300 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40"
          >
            Next
          </button>
        </div>
      </section>

      {/* Main grid: Steps + Selected Step Detail */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <section
          aria-labelledby="steps-heading"
          className="rounded border border-slate-200 bg-white lg:col-span-5"
        >
          <h2
            id="steps-heading"
            className="border-b border-slate-200 px-4 py-2.5 text-xs font-semibold uppercase tracking-wide text-slate-700"
          >
            Steps ({displayedState.steps.length})
          </h2>
          <ul className="divide-y divide-slate-100">
            {displayedState.steps.map((step) => {
              const handover = displayedState.handovers.find((h) => h.from_index === step.index);
              const isSelected = selectedStep?.id === step.id;
              return (
                <li key={step.id}>
                  {handover && (
                    <div className="border-y border-amber-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-900">
                      Worker handover (seq {handover.seq}):{" "}
                      <span className="font-mono">{handover.lost_worker_id ?? "unknown"}</span> lost
                      → <span className="font-mono">{handover.resumed_worker_id}</span> resumed
                      (attempt {handover.attempt})
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedStepId(step.id);
                      setConfirmApproveStepId(null);
                    }}
                    className={`flex w-full items-center justify-between gap-2 px-4 py-3 text-left hover:bg-slate-50 ${
                      isSelected ? "bg-slate-100" : "bg-white"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-slate-900">
                        #{step.index + 1} {step.name}
                      </div>
                      <div className="font-mono text-xs text-slate-500">
                        {step.kind} · worker: {step.worker_id ?? "—"} · attempt: {step.attempt}
                      </div>
                    </div>
                    <StatusBadge status={step.status} />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        <section
          aria-labelledby="detail-heading"
          className="rounded border border-slate-200 bg-white p-4 lg:col-span-7"
        >
          {!selectedStep ? (
            <p className="text-sm text-slate-600">Select a step to inspect details.</p>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
                <div>
                  <h2 id="detail-heading" className="text-sm font-semibold text-slate-900">
                    Step #{selectedStep.index + 1}: {selectedStep.name}
                  </h2>
                  <p className="font-mono text-xs text-slate-500">
                    idempotency_key: {selectedStep.idempotency_key}
                  </p>
                </div>
                <StatusBadge status={selectedStep.status} />
              </div>

              {/* Approval panel */}
              {selectedStep.approval && (
                <div className="space-y-3 rounded border border-amber-300 bg-amber-50 p-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-amber-950">Approval required</span>
                    <span className="rounded border border-amber-400 bg-white px-2 py-0.5 text-xs font-medium text-amber-900">
                      risk: {selectedStep.approval.risk}
                    </span>
                  </div>
                  <p className="text-slate-900">{selectedStep.approval.summary}</p>
                  {selectedStep.approval.expires_at && (
                    <p className="font-mono text-xs text-slate-700">
                      expires_at: {selectedStep.approval.expires_at}
                    </p>
                  )}

                  {selectedStep.approval.decision ? (
                    <div className="rounded border border-slate-200 bg-white p-2.5 text-xs text-slate-800">
                      <div>
                        <span className="font-semibold">Decision:</span>{" "}
                        {selectedStep.approval.decision}
                      </div>
                      <div>
                        <span className="font-semibold">By:</span>{" "}
                        {selectedStep.approval.decided_by ?? "system"}
                      </div>
                      {selectedStep.approval.reason && (
                        <div>
                          <span className="font-semibold">Reason:</span>{" "}
                          {selectedStep.approval.reason}
                        </div>
                      )}
                    </div>
                  ) : isReplaying ? (
                    <p className="text-xs text-amber-900">
                      Approval controls are disabled while viewing replay history.
                    </p>
                  ) : (
                    <div className="space-y-3">
                      <div className="space-y-1">
                        <label
                          htmlFor="operator-name"
                          className="block text-xs font-medium text-slate-800"
                        >
                          Operator name (recorded as decided_by; not authentication)
                        </label>
                        <input
                          id="operator-name"
                          type="text"
                          value={operatorName}
                          onChange={(e) => updateOperatorName(e.target.value)}
                          placeholder="e.g. ali-toprak"
                          className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                        />
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {confirmApproveStepId === selectedStep.id ? (
                          <>
                            <button
                              type="button"
                              disabled={submitting || !operatorName.trim()}
                              onClick={() => void handleApproval(selectedStep.id, "approve")}
                              className="rounded bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
                            >
                              Confirm approve
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmApproveStepId(null)}
                              className="rounded border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                            >
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={submitting || !operatorName.trim()}
                            onClick={() => setConfirmApproveStepId(selectedStep.id)}
                            className="rounded border border-emerald-700 bg-white px-3 py-1.5 text-xs font-medium text-emerald-800 hover:bg-emerald-50 disabled:opacity-50"
                          >
                            Approve...
                          </button>
                        )}
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="reject-reason"
                          className="block text-xs font-medium text-slate-800"
                        >
                          Reject reason (required)
                        </label>
                        <div className="flex flex-wrap gap-2">
                          <input
                            id="reject-reason"
                            type="text"
                            value={rejectReason}
                            onChange={(e) => setRejectReason(e.target.value)}
                            placeholder="Explain why this step is rejected"
                            className="min-w-0 flex-1 rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
                          />
                          <button
                            type="button"
                            disabled={submitting || !operatorName.trim() || !rejectReason.trim()}
                            onClick={() => void handleApproval(selectedStep.id, "reject")}
                            className="rounded bg-rose-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-800 disabled:opacity-50"
                          >
                            Reject
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Untrusted data rendered strictly as plain text */}
              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                  Input
                </h3>
                <pre className="max-h-48 overflow-auto rounded border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-800">
                  {safeJson(selectedStep.input)}
                </pre>
              </div>

              <div className="space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                  Output
                </h3>
                <pre className="max-h-48 overflow-auto rounded border border-slate-200 bg-slate-50 p-3 font-mono text-xs text-slate-800">
                  {displayedOutput === null ? "null" : safeJson(displayedOutput)}
                </pre>
              </div>

              {selectedStep.error && (
                <div className="rounded border border-rose-200 bg-rose-50 p-3 text-xs text-rose-900">
                  <span className="font-mono font-semibold">{selectedStep.error.code}</span>:{" "}
                  {selectedStep.error.message}
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      {/* Event timeline */}
      <section aria-labelledby="events-heading" className="rounded border border-slate-200 bg-white">
        <h2
          id="events-heading"
          className="border-b border-slate-200 px-4 py-2.5 text-xs font-semibold uppercase tracking-wide text-slate-700"
        >
          Event Timeline ({displayedState.events.length})
        </h2>
        <div className="max-h-80 overflow-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 bg-slate-50 text-slate-600">
              <tr className="border-b border-slate-200">
                <th className="px-4 py-2">seq</th>
                <th className="px-4 py-2">type</th>
                <th className="px-4 py-2">step</th>
                <th className="px-4 py-2">at (UTC)</th>
                <th className="px-4 py-2">data</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-mono">
              {displayedState.events.map((ev) => (
                <tr key={ev.seq} className="hover:bg-slate-50">
                  <td className="px-4 py-2 text-slate-700">{ev.seq}</td>
                  <td className="px-4 py-2 font-semibold text-slate-900">{ev.type}</td>
                  <td className="px-4 py-2 text-slate-600">{ev.step_id ?? "—"}</td>
                  <td className="px-4 py-2 text-slate-600">{ev.at}</td>
                  <td className="px-4 py-2 text-slate-700">{safeJson(ev.data)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
