import type { ListRunsResponse } from "./types.ts";

/** Puts a newly loaded first page over the runs on show and keeps the older ones below it. */
export function refreshed(old: ListRunsResponse | null, page: ListRunsResponse): ListRunsResponse {
  const last = page.items[page.items.length - 1];
  const at = old && last ? old.items.findIndex((r) => r.id === last.id) : -1;
  // Without a common run there may be others in between that nobody has loaded: start again from the new page.
  if (old === null || at < 0 || at === old.items.length - 1) return page;
  return { items: [...page.items, ...old.items.slice(at + 1)], next_cursor: old.next_cursor };
}
