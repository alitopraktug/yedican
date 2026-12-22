"""Write docs/examples/runs.json: what the real engine records in typical situations.

From the engine directory:  python -m tests.export_examples

The panel is developed without a server. These examples are its test data: replaying `events` over `initial`
must give `final`, in the shapes of docs/API.md.
"""

import json
import uuid
from datetime import datetime
from decimal import Decimal
from pathlib import Path

import psycopg
from psycopg.conninfo import make_conninfo

from yedican import store

from .conftest import SERVER
from .helpers import approval, expire_lease, step

OUT = Path(__file__).resolve().parents[2] / "docs" / "examples" / "runs.json"
RUN = ["id", "name", "status", "created_at", "started_at", "finished_at", "worker_id", "attempt", "cost_used",
       "cost_limit", "last_seq", "error"]
STEP = ["id", "run_id", "index", "kind", "name", "status", "attempt", "worker_id", "started_at",
        "finished_at", "input", "output", "error", "cost", "idempotency_key", "approval"]
EVENT = ["seq", "run_id", "step_id", "type", "at", "data"]
ERROR = {"code": "TimeoutError", "message": "the service did not answer"}


def plain(value):
    if isinstance(value, Decimal):
        return float(value)
    return value.isoformat() if isinstance(value, datetime) else str(value)


def rows(conn, table, fields, order, run_id):
    key = "id" if table == "runs" else "run_id"
    found = conn.execute(f"SELECT * FROM {table} WHERE {key} = %s ORDER BY {order}", (run_id,)).fetchall()
    return [{f: r[f] for f in fields} for r in found]


def snapshot(conn, run_id):
    return {"run": rows(conn, "runs", RUN, "id", run_id)[0],
            "steps": rows(conn, "steps", STEP, "index", run_id)}


def work(conn, run_id, worker="worker-a", *, stop_after=None, crash=False, errors=0):
    """Act as one worker: run steps, optionally fail first, stop early or die inside a step."""
    claim, done = store.claim_run(conn, worker, 60), 0
    assert claim.run_id == run_id
    while done != stop_after and (s := store.begin_next_step(conn, claim)):
        if crash:
            expire_lease(conn, run_id)
            return
        if errors:
            errors -= 1
            if not store.fail_step(conn, claim, s, ERROR, 3):
                return
            continue
        store.complete_step(conn, claim, s, {"result": f"{s['name']} done"})
        done += 1
    return claim


def waiting_step(conn, run_id):
    return conn.execute("SELECT id FROM steps WHERE run_id = %s AND status = 'waiting_approval'",
                        (run_id,)).fetchone()["id"]


def success(conn, r):
    work(conn, r)


def retry(conn, r):
    work(conn, r, errors=1)


def failed(conn, r):
    work(conn, r, errors=3)


def resumed(conn, r):
    claim = work(conn, r, stop_after=1)
    store.begin_next_step(conn, claim)
    expire_lease(conn, r)
    work(conn, r, "worker-b")


def approved(conn, r):
    work(conn, r)
    store.resolve_approval(conn, waiting_step(conn, r), "approve", "ali", "checked")
    work(conn, r, "worker-b")


def rejected(conn, r):
    work(conn, r)
    store.resolve_approval(conn, waiting_step(conn, r), "reject", "ali", "too risky")


def expired(conn, r):
    work(conn, r)
    conn.execute("""UPDATE steps SET approval = approval || '{"expires_at": "2000-01-01T00:00:00+00:00"}'
                    WHERE id = %s""", (waiting_step(conn, r),))
    store.expire_approvals(conn)


def crash_limit(conn, r):
    for n in range(6):
        work(conn, r, f"worker-{n}", crash=True)


def cancelled(conn, r):
    claim = work(conn, r, stop_after=1)
    store.cancel_run(conn, r)
    store.begin_next_step(conn, claim)


PLAN = [step("plan", kind="llm", input={"goal": "tidy up"}, cost=2),
        step("delete_files", input={"path": "/tmp/old"}, cost=1),
        step("report", kind="code", input=None, cost=0.5)]
RISKY = [PLAN[0], PLAN[1] | {"approval": approval(summary="Delete /tmp/old", timeout_s=600)}, PLAN[2]]
SCENARIOS = {
    "success": (PLAN, 10, success),
    "retry_after_failure": (PLAN, 10, retry),
    "failed": (PLAN, 10, failed),
    "worker_lost_and_resumed": (PLAN, 10, resumed),
    "waiting_approval": (RISKY, None, success),
    "approved": (RISKY, None, approved),
    "rejected": (RISKY, None, rejected),
    "expired": (RISKY, None, expired),
    "budget_exceeded": (PLAN, 2.5, success),
    "worker_crash_limit": (PLAN, None, crash_limit),
    "cancelled": (PLAN, 10, cancelled),
}


def export(conn) -> list[dict]:
    examples = []
    for name, (steps, limit, play) in SCENARIOS.items():
        run_id = store.create_run(conn, name.replace("_", " "), steps, limit)
        initial = snapshot(conn, run_id)
        play(conn, run_id)
        events = rows(conn, "events", EVENT, "seq", run_id)
        final = snapshot(conn, run_id)
        examples.append({"scenario": name, "initial": initial, "events": events, "final": final})
    return examples


def main() -> None:
    name = f"yedican_examples_{uuid.uuid4().hex[:8]}"
    with psycopg.connect(SERVER, autocommit=True) as admin:
        admin.execute(f"CREATE DATABASE {name}")
        try:
            with store.connect(make_conninfo(SERVER, dbname=name)) as conn:
                store.create_schema(conn)
                examples = export(conn)
        finally:
            admin.execute(f"DROP DATABASE {name} WITH (FORCE)")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(examples, indent=1, default=plain) + "\n", encoding="utf-8")
    print(f"{len(examples)} examples written to {OUT}")


if __name__ == "__main__":
    main()
