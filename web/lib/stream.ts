import type { YediCanClient } from "./api";
import type { RunEvent } from "./types";

export interface RunStreamOptions {
  client: YediCanClient;
  runId: string;
  getLastSeq: () => number;
  onEvent: (event: RunEvent) => void;
  onStatusChange?: (status: "connected" | "reconnecting" | "disconnected") => void;
  onError?: (err: unknown) => void;
}

/**
 * Manages live subscription with gap-filling via GET /events?after=lastSeq
 * and reconnect support using after=lastSeq.
 */
export function startRunStream(options: RunStreamOptions): {
  stop: () => void;
  fillGap: (afterSeq: number) => Promise<void>;
} {
  let filling = false;
  let stopped = false;

  async function fillGap(afterSeq: number): Promise<void> {
    if (filling || stopped) return;
    filling = true;
    try {
      const res = await options.client.getEvents(options.runId, afterSeq, 500);
      for (const item of res.items) {
        if (!stopped) options.onEvent(item);
      }
    } catch (err) {
      if (!stopped) options.onError?.(err);
    } finally {
      filling = false;
    }
  }

  const unsubscribe = options.client.subscribeEvents(options.runId, options.getLastSeq(), {
    onEvent: (event) => {
      const last = options.getLastSeq();
      if (event.seq <= last) return;
      if (event.seq > last + 1) {
        options.onEvent(event);
        void fillGap(last);
        return;
      }
      options.onEvent(event);
    },
    onStatusChange: options.onStatusChange,
    onError: options.onError,
  });

  return {
    stop: () => {
      stopped = true;
      unsubscribe();
    },
    fillGap,
  };
}
