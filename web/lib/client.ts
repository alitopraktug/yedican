import type { ApprovalRequestBody, ListEventsResponse, ListRunsResponse, NewRunBody, Run, RunEvent, Step } from "./types.ts";

export interface SocketHandlers {
  onOpen: () => void;
  onEvent: (event: RunEvent) => void;
  /** The connection ended without the caller asking for it. */
  onClose: () => void;
}

/** The calls of docs/API.md. The panel knows nothing else about where its data comes from. */
export interface Client {
  listRuns(limit: number, cursor: string | null): Promise<ListRunsResponse>;
  /** Not there when nothing can be executed, as in the demo. */
  createRun?(body: NewRunBody): Promise<Run>;
  getRun(id: string): Promise<Run>;
  getSteps(runId: string): Promise<Step[]>;
  getEvents(runId: string, after: number, limit: number): Promise<ListEventsResponse>;
  cancelRun(runId: string): Promise<void>;
  decide(stepId: string, body: ApprovalRequestBody): Promise<Step>;
  /** WS /runs/{id}/stream?after=N. Returns a function that closes the socket. */
  openStream(runId: string, after: number, handlers: SocketHandlers): () => void;
}

export class ApiError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
