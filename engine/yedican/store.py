"""Every state change of a run lives here, one transaction each.

Two rules keep this safe:
1. A worker owns a run only while its lease is valid, and `attempt` is the fencing token.
   Each write locks the run row and checks the token, so a worker that lost its lease cannot write.
2. State and its event are written in the same transaction, so history never disagrees with state.
"""

import json
import logging
import re
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import psycopg
from psycopg import errors
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from . import views

Row = dict[str, Any]
log = logging.getLogger("yedican.store")

MAX_AMOUNT = 1e12
MAX_STEPS = 1000  # per run
MAX_APPROVAL_S = 365 * 24 * 3600

# If the server vanishes without closing the connection, for example with its machine, notice it within half a minute
# instead of after a quarter of an hour. Windows ignores the last one.
CONNECTION = {"connect_timeout": 10, "keepalives_idle": 10, "keepalives_interval": 5, "keepalives_count": 3,
              "tcp_user_timeout": 25_000}


class LeaseLost(Exception):
    """Another worker owns the run now. Stop working on it, write nothing."""


class OutputRejected(Exception):
    """The step returned something that cannot be stored as JSON. Nothing was written."""


@dataclass(frozen=True)
class Claim:
    run_id: str
    worker_id: str
    attempt: int
    reason: str = "new"  # or "approved", "handed_over", "lost"


def address(dsn: str) -> str:
    """`dsn` with our settings for the connection, unless it has its own."""
    return make_conninfo(**CONNECTION | conninfo_to_dict(dsn))


def connect(dsn: str) -> psycopg.Connection[Row]:
    conn = psycopg.connect(address(dsn), autocommit=True)
    configure(conn)
    return conn


def configure(conn: psycopg.Connection) -> None:
    conn.row_factory = dict_row
    conn.execute("SET TIME ZONE 'UTC'")  # the contract promises UTC, whatever the server uses


def create_schema(conn: psycopg.Connection[Row]) -> None:
    schema = (Path(__file__).parent / "schema.sql").read_text(encoding="utf-8")
    names = re.findall(r"(?:TABLE|INDEX) IF NOT EXISTS (\w+)", schema)
    columns = re.findall(r"COLUMN IF NOT EXISTS (\w+)", schema)  # all of them in runs
    # Look first: even an index that exists locks its table, and that can end in a deadlock with a worker.
    if conn.execute("""SELECT bool_and(to_regclass(n) IS NOT NULL) AND %s::text[] <@ ARRAY(
                         SELECT attname::text FROM pg_attribute WHERE attrelid = to_regclass('runs')) AS ok
                       FROM unnest(%s::text[]) n""", (columns, names)).fetchone()["ok"]:
        return
    with conn.transaction():
        conn.execute("SELECT pg_advisory_xact_lock(7007)")  # two processes may start at the same time
        conn.execute(schema)


def prepare(dsn: str) -> None:
    """Wait until the database answers, then create what is missing in it."""
    while True:
        try:
            with connect(dsn) as conn:
                return create_schema(conn)
        except psycopg.OperationalError as e:
            log.warning("waiting for the database: %s", e)
            time.sleep(1)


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


def _is_number(value: Any, highest: float) -> bool:
    return isinstance(value, int | float) and 0 <= value <= highest  # false for NaN too


def _check_step(step: dict) -> None:
    if step.get("kind") not in ("llm", "tool", "code"):
        raise ValueError("kind must be llm, tool or code")
    if not isinstance(step.get("name"), str) or not step["name"]:
        raise ValueError("a step needs a name")
    if not _is_number(step.get("cost", 0), MAX_AMOUNT):
        raise ValueError(f"cost must be a number from 0 to {MAX_AMOUNT:g}")
    approval = step.get("approval")
    if approval is None:
        return
    if approval.get("risk") not in ("low", "medium", "high"):
        raise ValueError("approval.risk must be low, medium or high")
    if not isinstance(approval.get("summary"), str):
        raise ValueError("approval.summary must be text")
    if not _is_number(approval.get("timeout_s"), MAX_APPROVAL_S) or approval["timeout_s"] == 0:
        raise ValueError(f"approval.timeout_s must be above 0 and at most {MAX_APPROVAL_S}")


def _new_approval(risk: str, summary: str) -> dict:
    """The contract's Approval, before anyone was asked."""
    return {"risk": risk, "summary": summary, "requested_at": None, "expires_at": None,
            "decision": None, "decided_by": None, "decided_at": None, "reason": None}


def create_run(conn, name: str, steps: list[dict], cost_limit: float | None = None, queue: str = "workers") -> str:
    if not steps:
        raise ValueError("a run needs at least one step")
    if len(steps) > MAX_STEPS:
        raise ValueError(f"a run may have at most {MAX_STEPS} steps")
    if cost_limit is not None and not _is_number(cost_limit, MAX_AMOUNT):
        raise ValueError(f"cost_limit must be a number from 0 to {MAX_AMOUNT:g}")
    for s in steps:
        _check_step(s)
    with conn.transaction():
        run_id = conn.execute(
            "INSERT INTO runs (name, cost_limit, queue) VALUES (%s, %s, %s) RETURNING id", (name, cost_limit, queue)
        ).fetchone()["id"]
        _insert_steps(conn, run_id, 0, steps)
        _emit(conn, run_id, "run_queued")
    return str(run_id)


def _insert_steps(conn, run_id, first_index: int, steps: list[dict]) -> None:
    for i, s in enumerate(steps, first_index):
        approval = s.get("approval")
        conn.execute(
            """INSERT INTO steps (run_id, index, kind, name, input, cost, idempotency_key,
                                  approval, approval_timeout_s)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)""",
            (run_id, i, s["kind"], s["name"], Jsonb(s.get("input")), s.get("cost", 0),
             f"{run_id}:{i}",
             Jsonb(_new_approval(approval["risk"], approval["summary"])) if approval else None,
             approval["timeout_s"] if approval else None),
        )


def claim_run(conn, worker_id: str, lease_s: float, queue: str = "workers") -> Claim | None:
    """Take a queued run, or one whose worker handed it over or stopped renewing its lease."""
    with conn.transaction():
        run = conn.execute(
            """SELECT * FROM runs WHERE queue = %s AND (status = 'queued'
                  OR (status = 'running' AND lease_expires_at <= clock_timestamp()))
               ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1""", (queue,)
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
        if run["status"] == "queued":
            reason = "new" if attempt == 1 else "approved"
        elif run["worker_id"] is None:
            reason = "handed_over"
        else:
            reason = "lost"
            _emit(conn, run_id, "worker_lost", {"worker_id": run["worker_id"]})
            conn.execute(
                "UPDATE steps SET crashes = crashes + 1 WHERE run_id = %s AND status = 'running'", (run_id,)
            )
        if attempt == 1:
            _emit(conn, run_id, "run_started", {"worker_id": worker_id})
        else:
            nxt = conn.execute(
                "SELECT min(index) AS i FROM steps WHERE run_id = %s AND status <> 'succeeded'", (run_id,)
            ).fetchone()["i"]
            _emit(conn, run_id, "run_resumed",
                  {"worker_id": worker_id, "attempt": attempt, "from_index": nxt})
    return Claim(str(run_id), worker_id, attempt, reason)


def hand_over(conn, claim: Claim) -> None:
    """Let another worker continue the run at once. Only between two steps, so nothing has to be repeated."""
    with conn.transaction():
        _own(conn, claim)
        conn.execute("UPDATE runs SET worker_id = NULL, lease_expires_at = clock_timestamp() WHERE id = %s",
                     (claim.run_id,))


def renew_lease(conn, claim: Claim, lease_s: float) -> None:
    done = conn.execute(
        """UPDATE runs SET lease_expires_at = clock_timestamp() + make_interval(secs => %s)
           WHERE id = %s AND attempt = %s AND status = 'running'
             AND lease_expires_at > clock_timestamp()""",
        (lease_s, claim.run_id, claim.attempt),
    )
    if done.rowcount == 0:
        raise LeaseLost(claim.run_id)


def begin_next_step(conn, claim: Claim, max_crashes: int = 5) -> Row | None:
    """Return the next step to execute, or None when the worker should let go of the run.

    The cost is charged here, not on success: a failed or interrupted attempt used resources too.
    """
    with conn.transaction():
        run = _own(conn, claim)
        step = conn.execute(
            "SELECT * FROM steps WHERE run_id = %s AND status <> 'succeeded' ORDER BY index LIMIT 1",
            (run["id"],),
        ).fetchone()
        if step is None:
            _finish(conn, run["id"], "succeeded")
            return None
        if run["cancel_requested"]:
            _finish(conn, run["id"], "cancelled")
            return None
        if step["crashes"] >= max_crashes:
            message = f"{step['crashes']} workers in a row were lost while running {step['name']}"
            _fail(conn, run["id"], step["id"], {"code": "worker_crash_limit", "message": message})
            return None
        used = run["cost_used"] + step["cost"]
        if run["cost_limit"] is not None and used > run["cost_limit"]:
            _finish(conn, run["id"], "failed",
                    {"code": "budget_exceeded", "message": f"{step['name']} would exceed the cost limit"})
            return None
        if step["approval"] and step["approval"]["decision"] is None:
            _request_approval(conn, run["id"], step)
            return None
        step = conn.execute(
            """UPDATE steps SET status = 'running', attempt = attempt + 1, worker_id = %s,
               started_at = COALESCE(started_at, clock_timestamp()) WHERE id = %s RETURNING *""",
            (claim.worker_id, step["id"]),
        ).fetchone()
        conn.execute("UPDATE runs SET cost_used = %s WHERE id = %s", (used, run["id"]))
        _emit(conn, run["id"], "step_started",
              {"worker_id": claim.worker_id, "attempt": step["attempt"]}, step["id"])
        return step


def finished_steps(conn, before: Row) -> list[Row]:
    return conn.execute(
        """SELECT index, kind, name, input, output FROM steps
           WHERE run_id = %s AND index < %s AND status = 'succeeded' ORDER BY index""",
        (before["run_id"], before["index"]),
    ).fetchall()


def complete_step(conn, claim: Claim, step: Row, output: Any, next_steps: list[dict] | None = None) -> None:
    """Record a success. `next_steps` go to the end of the run, in the same transaction.

    So a decision and the steps it leads to are recorded together or not at all, and only once: a worker that takes over
    either finds both or makes the decision again.
    """
    next_steps = next_steps or []
    try:
        text = json.dumps(output, allow_nan=False)
        for s in next_steps:
            _check_step(s)
            json.dumps(s.get("input"), allow_nan=False)
    except (TypeError, ValueError, RecursionError) as e:
        raise OutputRejected(str(e)) from e
    try:
        with conn.transaction():
            run = _own(conn, claim)
            conn.execute(
                """UPDATE steps SET status = 'succeeded', output = %s::jsonb, error = NULL,
                   finished_at = clock_timestamp() WHERE id = %s""",
                (text, step["id"]),
            )
            _emit(conn, run["id"], "step_succeeded",
                  {"cost": float(step["cost"]), "cost_used": float(run["cost_used"])}, step["id"])
            if next_steps:
                _add_steps(conn, run["id"], step["id"], next_steps)
    except (errors.DataError, errors.ProgramLimitExceeded, errors.StatementTooComplex) as e:
        # Valid JSON that PostgreSQL refuses: NUL characters, lone surrogates, too deep, too big.
        raise OutputRejected(e.diag.message_primary) from e


def _add_steps(conn, run_id, by_step_id, steps: list[dict]) -> None:
    first = conn.execute("SELECT count(*) AS n FROM steps WHERE run_id = %s", (run_id,)).fetchone()["n"]
    if first + len(steps) > MAX_STEPS:
        raise OutputRejected(f"a run may have at most {MAX_STEPS} steps")
    _insert_steps(conn, run_id, first, steps)
    added = json.loads(views.to_json(views.steps(conn, run_id, first)))
    _emit(conn, run_id, "steps_added", {"steps": added}, by_step_id)


def _fail(conn, run_id, step_id, error: dict) -> None:
    """The step failed for good, and the run with it."""
    conn.execute(
        "UPDATE steps SET status = 'failed', error = %s, finished_at = clock_timestamp() WHERE id = %s",
        (Jsonb(error), step_id),
    )
    _emit(conn, run_id, "step_failed", {"error": error, "will_retry": False}, step_id)
    _finish(conn, run_id, "failed", error)


def fail_step(conn, claim: Claim, step: Row, error: dict, max_failures: int) -> bool:
    """Record a handler error. Returns True if the step will be tried again."""
    with conn.transaction():
        run = _own(conn, claim)
        failures = conn.execute(
            """UPDATE steps SET status = 'pending', failures = failures + 1, crashes = 0, error = %s
               WHERE id = %s RETURNING failures""",
            (Jsonb(error), step["id"]),
        ).fetchone()["failures"]
        if failures >= max_failures:
            _fail(conn, run["id"], step["id"], error)
            return False
        _emit(conn, run["id"], "step_failed", {"error": error, "will_retry": True}, step["id"])
        return True


def _request_approval(conn, run_id, step: Row) -> None:
    step = conn.execute(
        """UPDATE steps SET status = 'waiting_approval', approval = approval || jsonb_build_object(
             'requested_at', clock_timestamp(),
             'expires_at', clock_timestamp() + make_interval(secs => approval_timeout_s))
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
        _finish(conn, step["run_id"], "failed", {"code": code, "message": reason or "nobody decided in time"})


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


def cancel_run(conn, run_id) -> bool:
    """Returns False if there is nothing to cancel: the run has finished or does not exist."""
    with conn.transaction():
        run = conn.execute("SELECT * FROM runs WHERE id = %s FOR UPDATE", (run_id,)).fetchone()
        if run and run["status"] in ("queued", "waiting_approval"):
            _finish(conn, run_id, "cancelled")
        elif run and run["status"] == "running":
            conn.execute("UPDATE runs SET cancel_requested = true WHERE id = %s", (run_id,))
        else:
            return False
        return True
