"""Every state change of a run lives here, one transaction each.

Two rules keep this safe:
1. A worker owns a run only while its lease is valid, and `attempt` is the fencing token.
   Each write locks the run row and checks the token, so a worker that lost its lease cannot write.
2. State and its event are written in the same transaction, so history never disagrees with state.
"""

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

Row = dict[str, Any]


class LeaseLost(Exception):
    """Another worker owns the run now. Stop working on it, write nothing."""


@dataclass(frozen=True)
class Claim:
    run_id: str
    worker_id: str
    attempt: int


def connect(dsn: str) -> psycopg.Connection[Row]:
    return psycopg.connect(dsn, autocommit=True, row_factory=dict_row)


def create_schema(conn: psycopg.Connection[Row]) -> None:
    conn.execute((Path(__file__).parent / "schema.sql").read_text(encoding="utf-8"))


def _emit(conn, run_id, type_: str, data: dict | None = None, step_id=None) -> None:
    # The caller holds the run row lock, so seq has no gaps and no races.
    seq = conn.execute(
        "UPDATE runs SET last_seq = last_seq + 1 WHERE id = %s RETURNING last_seq", (run_id,)
    ).fetchone()["last_seq"]
    conn.execute(
        "INSERT INTO events (run_id, seq, step_id, type, data) VALUES (%s, %s, %s, %s, %s)",
        (run_id, seq, step_id, type_, Jsonb(data or {})),
    )


def _own(conn, claim: Claim) -> Row:
    """Lock the run and prove we still own it."""
    run = conn.execute(
        """SELECT * FROM runs WHERE id = %s AND attempt = %s AND status = 'running'
           AND lease_expires_at > clock_timestamp() FOR UPDATE""",
        (claim.run_id, claim.attempt),
    ).fetchone()
    if run is None:
        raise LeaseLost(claim.run_id)
    return run


def _finish(conn, run_id, status: str, error: dict | None = None) -> None:
    conn.execute(
        """UPDATE runs SET status = %s, error = %s, finished_at = clock_timestamp(),
           worker_id = NULL, lease_expires_at = NULL WHERE id = %s""",
        (status, Jsonb(error) if error else None, run_id),
    )
    conn.execute(
        """UPDATE steps SET status = 'cancelled'
           WHERE run_id = %s AND status IN ('pending','running','waiting_approval')""",
        (run_id,),
    )
    _emit(conn, run_id, "run_finished", {"status": status, "error": error})


def create_run(conn, name: str, steps: list[dict], cost_limit: float | None = None) -> str:
    if not steps:
        raise ValueError("a run needs at least one step")
    with conn.transaction():
        run_id = conn.execute(
            "INSERT INTO runs (name, cost_limit) VALUES (%s, %s) RETURNING id", (name, cost_limit)
        ).fetchone()["id"]
        for i, s in enumerate(steps):
            approval = s.get("approval")
            conn.execute(
                """INSERT INTO steps (run_id, index, kind, name, input, cost, idempotency_key, approval)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s)""",
                (run_id, i, s["kind"], s["name"], Jsonb(s.get("input")), s.get("cost", 0),
                 f"{run_id}:{i}", Jsonb({**approval, "decision": None}) if approval else None),
            )
        _emit(conn, run_id, "run_queued")
    return str(run_id)


def claim_run(conn, worker_id: str, lease_s: float) -> Claim | None:
    """Take a queued run, or one whose worker stopped renewing its lease."""
    with conn.transaction():
        run = conn.execute(
            """SELECT * FROM runs WHERE status = 'queued'
                  OR (status = 'running' AND lease_expires_at <= clock_timestamp())
               ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1"""
        ).fetchone()
        if run is None:
            return None
        run_id, attempt = run["id"], run["attempt"] + 1
        conn.execute(
            """UPDATE runs SET status = 'running', worker_id = %s, attempt = %s,
               started_at = COALESCE(started_at, clock_timestamp()),
               lease_expires_at = clock_timestamp() + make_interval(secs => %s) WHERE id = %s""",
            (worker_id, attempt, lease_s, run_id),
        )
        if run["status"] == "running":
            _emit(conn, run_id, "worker_lost", {"worker_id": run["worker_id"]})
        if attempt == 1:
            _emit(conn, run_id, "run_started", {"worker_id": worker_id})
        else:
            nxt = conn.execute(
                "SELECT min(index) AS i FROM steps WHERE run_id = %s AND status <> 'succeeded'", (run_id,)
            ).fetchone()["i"]
            _emit(conn, run_id, "run_resumed",
                  {"worker_id": worker_id, "attempt": attempt, "from_index": nxt})
    return Claim(str(run_id), worker_id, attempt)


def renew_lease(conn, claim: Claim, lease_s: float) -> None:
    done = conn.execute(
        """UPDATE runs SET lease_expires_at = clock_timestamp() + make_interval(secs => %s)
           WHERE id = %s AND attempt = %s AND status = 'running'
             AND lease_expires_at > clock_timestamp()""",
        (lease_s, claim.run_id, claim.attempt),
    )
    if done.rowcount == 0:
        raise LeaseLost(claim.run_id)


def begin_next_step(conn, claim: Claim) -> Row | None:
    """Return the next step to execute, or None when the worker should let go of the run."""
    with conn.transaction():
        run = _own(conn, claim)
        if run["cancel_requested"]:
            _finish(conn, run["id"], "cancelled")
            return None
        step = conn.execute(
            "SELECT * FROM steps WHERE run_id = %s AND status <> 'succeeded' ORDER BY index LIMIT 1",
            (run["id"],),
        ).fetchone()
        if step is None:
            _finish(conn, run["id"], "succeeded")
            return None
        if run["cost_limit"] is not None and run["cost_used"] + step["cost"] > run["cost_limit"]:
            _finish(conn, run["id"], "failed",
                    {"code": "budget_exceeded", "message": f"step {step['index']} would exceed the limit"})
            return None
        if step["approval"] and step["approval"]["decision"] is None:
            _request_approval(conn, run["id"], step)
            return None
        step = conn.execute(
            """UPDATE steps SET status = 'running', attempt = attempt + 1, worker_id = %s,
               started_at = COALESCE(started_at, clock_timestamp()) WHERE id = %s RETURNING *""",
            (claim.worker_id, step["id"]),
        ).fetchone()
        _emit(conn, run["id"], "step_started",
              {"worker_id": claim.worker_id, "attempt": step["attempt"]}, step["id"])
        return step


def complete_step(conn, claim: Claim, step: Row, output: Any) -> None:
    with conn.transaction():
        run = _own(conn, claim)
        conn.execute(
            """UPDATE steps SET status = 'succeeded', output = %s, error = NULL,
               finished_at = clock_timestamp() WHERE id = %s""",
            (Jsonb(output), step["id"]),
        )
        used = run["cost_used"] + step["cost"]
        conn.execute("UPDATE runs SET cost_used = %s WHERE id = %s", (used, run["id"]))
        _emit(conn, run["id"], "step_succeeded", {"cost": step["cost"], "cost_used": used}, step["id"])


def fail_step(conn, claim: Claim, step: Row, error: dict, max_failures: int) -> bool:
    """Record a handler error. Returns True if the step will be tried again."""
    with conn.transaction():
        run = _own(conn, claim)
        retry = step["failures"] + 1 < max_failures
        conn.execute(
            """UPDATE steps SET status = %s, failures = failures + 1, error = %s,
               finished_at = CASE WHEN %s THEN NULL ELSE clock_timestamp() END WHERE id = %s""",
            ("pending" if retry else "failed", Jsonb(error), retry, step["id"]),
        )
        _emit(conn, run["id"], "step_failed", {"error": error, "will_retry": retry}, step["id"])
        if not retry:
            _finish(conn, run["id"], "failed", error)
        return retry


def _request_approval(conn, run_id, step: Row) -> None:
    step = conn.execute(
        """UPDATE steps SET status = 'waiting_approval', approval = approval || jsonb_build_object(
             'requested_at', clock_timestamp(),
             'expires_at', clock_timestamp() + make_interval(secs => (approval->>'timeout_s')::float8))
           WHERE id = %s RETURNING *""",
        (step["id"],),
    ).fetchone()
    # No lease while waiting: a person may take hours and must not block a worker.
    conn.execute(
        """UPDATE runs SET status = 'waiting_approval', worker_id = NULL, lease_expires_at = NULL
           WHERE id = %s""",
        (run_id,),
    )
    _emit(conn, run_id, "approval_requested", {"approval": step["approval"]}, step["id"])


def _resolve(conn, step: Row, decision: str, decided_by: str | None, reason: str | None) -> None:
    conn.execute(
        """UPDATE steps SET status = 'pending', approval = approval || jsonb_build_object(
             'decision', %s::text, 'decided_by', %s::text, 'reason', %s::text,
             'decided_at', clock_timestamp())
           WHERE id = %s""",
        (decision, decided_by, reason, step["id"]),
    )
    _emit(conn, step["run_id"], "approval_resolved",
          {"decision": decision, "decided_by": decided_by, "reason": reason}, step["id"])
    if decision == "approve":
        conn.execute("UPDATE runs SET status = 'queued' WHERE id = %s", (step["run_id"],))
    else:
        code = "approval_rejected" if decision == "reject" else "approval_expired"
        _finish(conn, step["run_id"], "failed", {"code": code, "message": reason or code})


def _lock_waiting(conn, step_id) -> Row | None:
    # Lock order is always run, then step.
    conn.execute(
        "SELECT 1 FROM runs WHERE id = (SELECT run_id FROM steps WHERE id = %s) FOR UPDATE", (step_id,)
    )
    return conn.execute(
        """SELECT *, (approval->>'expires_at')::timestamptz <= clock_timestamp() AS expired
           FROM steps WHERE id = %s AND status = 'waiting_approval'""",
        (step_id,),
    ).fetchone()


def resolve_approval(conn, step_id, decision: str, decided_by: str, reason: str | None = None) -> bool:
    """Returns False if the step is not waiting any more (already decided or expired)."""
    if decision not in ("approve", "reject"):
        raise ValueError("decision must be approve or reject")
    if decision == "reject" and not reason:
        raise ValueError("a rejection needs a reason")
    with conn.transaction():
        step = _lock_waiting(conn, step_id)
        if step is None:
            return False
        if step["expired"]:
            _resolve(conn, step, "expired", None, None)
            return False
        _resolve(conn, step, decision, decided_by, reason)
        return True


def expire_approvals(conn) -> int:
    ids = conn.execute(
        """SELECT id FROM steps WHERE status = 'waiting_approval'
           AND (approval->>'expires_at')::timestamptz <= clock_timestamp()"""
    ).fetchall()
    count = 0
    for row in ids:
        with conn.transaction():
            step = _lock_waiting(conn, row["id"])
            if step and step["expired"]:
                _resolve(conn, step, "expired", None, None)
                count += 1
    return count


def cancel_run(conn, run_id) -> None:
    with conn.transaction():
        run = conn.execute("SELECT * FROM runs WHERE id = %s FOR UPDATE", (run_id,)).fetchone()
        if run and run["status"] in ("queued", "waiting_approval"):
            _finish(conn, run_id, "cancelled")
        elif run and run["status"] == "running":
            conn.execute("UPDATE runs SET cancel_requested = true WHERE id = %s", (run_id,))
