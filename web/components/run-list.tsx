"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { UNREACHABLE } from "@/lib/api-client";
import { ApiError } from "@/lib/client";
import { ago, dateTime, howOften } from "@/lib/format";
import { refreshed } from "@/lib/refresh";
import type { ListRunsResponse } from "@/lib/types";
import { useNow } from "@/lib/use-run";
import { usePanel } from "./panel";
import { Cost, Status } from "./status";

const PAGE_SIZE = 20;
const MOST = 200; // the API allows no longer page
const REFRESH_MS = 3000;

export function RunList() {
  const { client, base } = usePanel();
  const [list, setList] = useState<ListRunsResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const now = useNow(30_000);
  const shown = useRef(0);
  shown.current = list?.items.length ?? 0;

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const page = await client.listRuns(Math.min(MOST, Math.max(PAGE_SIZE, shown.current)), null);
        if (!active) return;
        setList((old) => refreshed(old, page));
        setError(null);
      } catch (e) {
        if (active) setError(e);
      }
      if (active) timer = setTimeout(() => void refresh(), REFRESH_MS);
    };
    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [client]);

  async function loadOlder(cursor: string) {
    setBusy(true);
    try {
      const page = await client.listRuns(PAGE_SIZE, cursor);
      // The list may have changed meanwhile. Then the button is still there to ask again.
      setList((old) => old?.next_cursor === cursor
        ? { items: [...old.items, ...page.items], next_cursor: page.next_cursor } : old);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h1>Runs</h1>
      {error !== null && (
        <div role="alert" className="notice bad">
          <p>
            {error instanceof Error ? error.message : "The runs could not be loaded."} Trying again…
            {list && " The list below may be out of date."}
          </p>
          {!list && error instanceof ApiError && error.code === UNREACHABLE && (
            <p>
              Start it as described in the README. It also refuses panels at an address it was not told about, here{" "}
              <span className="mono">{location.origin}</span>. Without it, you can look at{" "}
              <Link href="/demo">recorded runs</Link>.
            </p>
          )}
        </div>
      )}
      {list === null ? (
        error === null && <p className="quiet">Loading runs…</p>
      ) : list.items.length === 0 ? (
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
              {list.items.map((run) => (
                <tr key={run.id}>
                  <td className="name">
                    <Link href={`${base}/runs/${encodeURIComponent(run.id)}`} prefetch={false}>{run.name}</Link>
                    {run.error && <span className="why">{run.error.message}</span>}
                  </td>
                  <td><Status status={run.status} /></td>
                  <td data-label="Picked up">{howOften(run.attempt)}</td>
                  <td data-label="Cost"><Cost used={run.cost_used} limit={run.cost_limit} /></td>
                  <td className="quiet" title={dateTime(run.created_at)}>{ago(run.created_at, now)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {list?.next_cursor && (
        <button type="button" className="more" onClick={() => void loadOlder(list.next_cursor!)} disabled={busy}>
          Load older runs
        </button>
      )}
    </>
  );
}
