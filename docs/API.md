# API contract v1

Changes need agreement from both sides (engine and web). All times are ISO 8601 UTC.

## Types

```ts
type RunStatus  = "queued" | "running" | "waiting_approval" | "succeeded" | "failed" | "cancelled";
type StepStatus = "pending" | "running" | "waiting_approval" | "succeeded" | "failed" | "cancelled";

interface Run {
  id: string; name: string; status: RunStatus;
  created_at: string; started_at: string | null; finished_at: string | null;
  worker_id: string | null;      // null while nobody holds the run
  attempt: number;               // how many times a worker has claimed the run
  cost_used: number; cost_limit: number | null;   // abstract units, not money
  last_seq: number;
  error: ErrorInfo | null;
}

interface Step {
  id: string; run_id: string; index: number;      // index starts at 0
  kind: "llm" | "tool" | "code"; name: string; status: StepStatus;
  attempt: number; worker_id: string | null;
  started_at: string | null; finished_at: string | null;
  input: unknown; output: unknown | null; error: ErrorInfo | null;
  cost: number;
  idempotency_key: string;       // stable across attempts: same key, same effect
  approval: Approval | null;     // null when the step needs no approval
}

interface Approval {
  risk: "low" | "medium" | "high"; summary: string;
  requested_at: string | null; expires_at: string | null;
  decision: "approve" | "reject" | "expired" | null;
  decided_by: string | null; decided_at: string | null; reason: string | null;
}

interface ErrorInfo { code: string; message: string }
interface Event { seq: number; run_id: string; step_id: string | null; type: EventType; at: string; data: object }
```

## Events

`seq` starts at 1 and has no gaps within a run.

| type | data |
|---|---|
| `run_queued` | `{}` |
| `run_started` | `{ worker_id }` |
| `step_started` | `{ worker_id, attempt }` |
| `step_succeeded` | `{ cost, cost_used }` |
| `step_failed` | `{ error, will_retry }` |
| `worker_lost` | `{ worker_id }` |
| `run_resumed` | `{ worker_id, attempt, from_index }` |
| `approval_requested` | `{ approval }` |
| `approval_resolved` | `{ decision, decided_by, reason }` |
| `steps_added` | `{ steps }`: the `Step[]` that the step `step_id` added to the end of the run |
| `run_finished` | `{ status, error }`, status is `succeeded`, `failed` or `cancelled` |

## Endpoints

| Call | Notes |
|---|---|
| `POST /runs` | `{ name, cost_limit?, steps: [{ kind, name, input, cost?, approval?: { risk, summary, timeout_s } }] }` → 201 `Run` |
| `GET /runs?limit=50&cursor=` | newest first → `{ items: Run[], next_cursor: string \| null }`, limit at most 200 |
| `GET /runs/{id}` | `Run` |
| `GET /runs/{id}/steps` | `Step[]` ordered by index |
| `GET /runs/{id}/events?after=0&limit=500` | `{ items: Event[], last_seq }`, ordered by seq |
| `POST /runs/{id}/cancel` | 202; takes effect between steps |
| `POST /steps/{id}/approval` | `{ decision: "approve" \| "reject", decided_by, reason? }` → `Step`; `reason` is required for `reject`; 409 if already decided or expired |
| `WS /runs/{id}/stream?after=N` | sends every event with `seq > N`, then live ones |

Errors: `{ "error": { "code", "message" } }` with 400, 404, 409 or 422.

## Rules for clients

1. Keep `lastSeq`. Ignore an event with `seq <= lastSeq`.
2. If `seq > lastSeq + 1`, there is a gap: call `GET /events?after=lastSeq`, then continue.
3. On reconnect, open the socket with `after=lastSeq`.
4. A rejected or expired approval ends the run as `failed` with code `approval_rejected` or `approval_expired`.

## What is guaranteed

Steps run **at least once**. An effect happens **once** only if the target honours `idempotency_key`; the engine always sends the same key for the same step. We do not claim "exactly-once execution".
