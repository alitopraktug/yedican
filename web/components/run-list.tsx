"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { demoClient as client } from "@/lib/demo-client";
import { ago, dateTime } from "@/lib/format";
import type { Run } from "@/lib/types";
import { useNow } from "@/lib/use-run";
import { Cost, Status } from "./status";

const PAGE_SIZE = 20;

export function RunList() {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = useNow(30_000);

  const load = useCallback(async (after: string | null) => {
    setBusy(true);
    setError(null);
    try {
      const page = await client.listRuns(PAGE_SIZE, after);
      setRuns((old) => {
        if (after === null || old === null) return page.items;
        const known = new Set(old.map((r) => r.id));
        return [...old, ...page.items.filter((r) => !known.has(r.id))];
      });
      setCursor(page.next_cursor);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The runs could not be loaded.");
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => void load(null), [load]);

  return (
    <>
      <div className="title-row">
        <h1>Runs</h1>
        <button type="button" onClick={() => void load(null)} disabled={busy}>Refresh</button>
      </div>
      {error && <p role="alert" className="notice bad">{error}</p>}
      {runs === null ? (
        !error && <p className="quiet">Loading runs…</p>
      ) : runs.length === 0 ? (
        <p className="empty">No runs yet. A run appears here as soon as it is added to the queue.</p>
      ) : (
        <div className="table-box">
          <table className="runs">
            <thead>
              <tr>
                <th>Run</th>
                <th>Status</th>
                <th title="How many times a worker picked up the run">Picked up</th>
                <th title="Abstract units, not money">Cost</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.id}>
                  <td className="name">
                    <Link href={`/runs/${encodeURIComponent(run.id)}`}>{run.name}</Link>
                    {run.error && <span className="why">{run.error.message}</span>}
                  </td>
                  <td><Status status={run.status} /></td>
                  <td data-label="Picked up">{run.attempt === 1 ? "once" : `${run.attempt} times`}</td>
                  <td data-label="Cost"><Cost used={run.cost_used} limit={run.cost_limit} /></td>
                  <td className="quiet" title={dateTime(run.created_at)}>{ago(run.created_at, now)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {cursor && (
        <button type="button" className="more" onClick={() => void load(cursor)} disabled={busy}>
          Load older runs
        </button>
      )}
    </>
  );
}
