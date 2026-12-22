"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { StatusBadge } from "@/components/status-badge";
import { apiClient } from "@/lib/api";
import type { Run } from "@/lib/types";

const PAGE_SIZE = 5;

function formatCost(used: number, limit: number | null): string {
  return limit === null ? `${used} / unlimited` : `${used} / ${limit}`;
}

export function RunList() {
  const [runs, setRuns] = useState<Run[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiClient.listRuns(PAGE_SIZE);
      setRuns(res.items);
      setNextCursor(res.next_cursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load runs.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await apiClient.listRuns(PAGE_SIZE, nextCursor);
      setRuns((prev) => [...prev, ...res.items]);
      setNextCursor(res.next_cursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load more runs.");
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <section aria-labelledby="runs-heading" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 id="runs-heading" className="text-lg font-semibold text-slate-900">
            Runs
          </h1>
          <p className="text-xs text-slate-500">
            Newest first. Cost is shown in abstract units (not currency).
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadInitial()}
          className="rounded border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
        >
          Refresh
        </button>
      </div>

      {error && (
        <div role="alert" className="rounded border border-rose-300 bg-rose-50 p-3 text-sm text-rose-900">
          {error}
        </div>
      )}

      {loading ? (
        <div className="rounded border border-slate-200 bg-white p-6 text-sm text-slate-600">
          Loading runs...
        </div>
      ) : runs.length === 0 ? (
        <div className="rounded border border-slate-200 bg-white p-6 text-sm text-slate-600">
          No runs found.
        </div>
      ) : (
        <div className="overflow-x-auto rounded border border-slate-200 bg-white">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-xs font-medium uppercase tracking-wide text-slate-600">
                <th className="px-4 py-2.5">Run</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5">Worker</th>
                <th className="px-4 py-2.5">Attempt</th>
                <th className="px-4 py-2.5">Cost (used / limit)</th>
                <th className="px-4 py-2.5">Created (UTC)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {runs.map((run) => (
                <tr key={run.id} className="hover:bg-slate-50">
                  <td className="px-4 py-3">
                    <Link
                      href={`/runs/${encodeURIComponent(run.id)}`}
                      className="font-medium text-slate-900 underline-offset-2 hover:underline"
                    >
                      {run.name}
                    </Link>
                    <div className="font-mono text-xs text-slate-500">{run.id}</div>
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge status={run.status} />
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-slate-700">
                    {run.worker_id ?? "—"}
                  </td>
                  <td className="px-4 py-3 text-xs text-slate-700">{run.attempt}</td>
                  <td className="px-4 py-3 font-mono text-xs text-slate-700">
                    {formatCost(run.cost_used, run.cost_limit)}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-slate-600">
                    {run.created_at}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {nextCursor && !loading && (
        <div className="flex justify-center">
          <button
            type="button"
            disabled={loadingMore}
            onClick={() => void loadMore()}
            className="rounded border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50"
          >
            {loadingMore ? "Loading..." : "Load more"}
          </button>
        </div>
      )}
    </section>
  );
}
