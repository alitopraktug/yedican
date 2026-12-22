import { ApiError, type Client } from "./client.ts";
import type { ApiErrorResponse, RunEvent } from "./types.ts";

export const UNREACHABLE = "unreachable";
const TIMEOUT_MS = 10_000; // a server that hangs must not look like one that is slow forever

/** Talks to the engine's API (docs/API.md) at `url`, for example http://127.0.0.1:8000. */
export function createApiClient(url: string, timeoutMs = TIMEOUT_MS): Client {
  async function call<T>(path: string, body?: object): Promise<T> {
    let response: Response;
    let answer: unknown;
    try {
      response = await fetch(url + path, {
        method: body ? "POST" : "GET",
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body && JSON.stringify(body),
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      answer = await response.json().catch((e: unknown) => {
        if (e instanceof SyntaxError) return null; // not from our API, perhaps from a proxy in between
        throw e;
      });
    } catch {
      throw new ApiError(UNREACHABLE, `No answer from the API at ${url}.`);
    }
    if (response.ok && answer !== null) return answer as T;
    const { code, message } = (answer as ApiErrorResponse | null)?.error ?? {};
    throw new ApiError(code ?? "unexpected", message ?? `Unexpected answer from ${url} (status ${response.status}).`);
  }
  const run = (id: string) => `/runs/${encodeURIComponent(id)}`;

  return {
    listRuns: (limit, cursor) =>
      call(`/runs?limit=${limit}${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`),
    createRun: (body) => call("/runs", body),
    getRun: (id) => call(run(id)),
    getSteps: (id) => call(`${run(id)}/steps`),
    getEvents: (id, after, limit) => call(`${run(id)}/events?after=${after}&limit=${limit}`),
    cancelRun: async (id) => void (await call(`${run(id)}/cancel`, {})),
    decide: (stepId, body) => call(`/steps/${encodeURIComponent(stepId)}/approval`, body),
    openStream(id, after, { onOpen, onEvent, onClose }) {
      const socket = new WebSocket(`${url.replace(/^http/, "ws")}${run(id)}/stream?after=${after}`);
      socket.onopen = onOpen;
      socket.onmessage = (message) => onEvent(JSON.parse(message.data as string) as RunEvent);
      socket.onclose = onClose;
      return () => {
        socket.onopen = socket.onmessage = socket.onclose = null;
        socket.close();
      };
    },
  };
}
