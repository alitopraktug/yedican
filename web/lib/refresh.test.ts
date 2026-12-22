import assert from "node:assert/strict";
import { test } from "node:test";
import { refreshed } from "./refresh.ts";
import type { ListRunsResponse, Run, RunStatus } from "./types.ts";

const list = (ids: string, next_cursor: string | null = null, status: RunStatus = "running"): ListRunsResponse => ({
  items: [...ids].map((id) => ({ id, status }) as Run), next_cursor,
});
const ids = (l: ListRunsResponse) => l.items.map((r) => r.id).join("");

test("a refresh updates the runs on show, adds new ones and keeps older ones", () => {
  const next = refreshed(list("dcba", "older than a"), list("fedc", "older than c", "succeeded"));
  assert.equal(ids(next), "fedcba");
  assert.deepEqual(next.items.map((r) => r.status === "succeeded"), [true, true, true, true, false, false]);
  assert.equal(next.next_cursor, "older than a");
});

test("a refresh of the whole list takes over its cursor", () => {
  assert.equal(refreshed(list("ba"), list("cba", "older than a")).next_cursor, "older than a");
});

test("many new runs at once leave no hidden gap", () => {
  const next = refreshed(list("ba"), list("zyx", "older than x"));
  assert.equal(ids(next), "zyx");
  assert.equal(next.next_cursor, "older than x");
});

test("an empty list stays empty, and the first page is taken as it is", () => {
  assert.equal(ids(refreshed(list(""), list(""))), "");
  assert.equal(ids(refreshed(null, list("ba"))), "ba");
});
