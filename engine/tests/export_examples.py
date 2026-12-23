"""Write docs/examples/runs.json: what the real engine records in typical situations.

From the engine directory:  python -m tests.export_examples

The panel is developed without a server. These examples are its test data: replaying `events` over `initial`
must give `final`, in the shapes of docs/API.md.
"""

import contextlib
import json
import tempfile
import time
import uuid
from pathlib import Path

import psycopg
from psycopg.conninfo import make_conninfo

from yedican import store, views
from yedican.agent import Workspace, make_handlers, make_tools
from yedican.ollama import Reply
from yedican.worker import Continue, Lease, StepContext

from .conftest import SERVER
from .helpers import Script, approval, expire_lease, step

OUT = Path(__file__).resolve().parents[2] / "docs" / "examples" / "runs.json"
ERROR = {"code": "ModelError", "message": "the model did not answer"}


def snapshot(conn, run_id):
    return {"run": views.run(conn, run_id), "steps": views.steps(conn, run_id)}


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
        store.complete_step(conn, claim, s, OUTPUTS[s["name"]])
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


def handed_over(conn, r):
    store.hand_over(conn, work(conn, r, stop_after=1))
    work(conn, r, "worker-b")


def approved(conn, r):
    work(conn, r)
    store.resolve_approval(conn, waiting_step(conn, r), "approve", "reviewer", "checked")
    work(conn, r, "worker-b")


def rejected(conn, r):
    work(conn, r)
    store.resolve_approval(conn, waiting_step(conn, r), "reject", "reviewer", "the photo shows no damage")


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


SALES = "region,amount\nnorth,120\nsouth,80\nnorth,45\nwest,60\n"
TOTALS = """import csv

totals = {}
with open("sales.csv") as f:
    for row in csv.DictReader(f):
        totals[row["region"]] = totals.get(row["region"], 0) + int(row["amount"])
for region, total in totals.items():
    print(region, total)
"""
REPORT = "# Sales by region\n\n- north: 165\n- south: 80\n- west: 60\n"
# The replies are written by hand. Everything else in the recording is real: the engine, the tools and their results.
REPLIES = [
    Reply("I look at the data first.", "read_file", {"name": "sales.csv"}),
    Reply("Now I add up the amounts for each region.", "run_python", {"code": TOTALS}),
    Reply("I save the totals.", "save_file", {"name": "report.md", "text": REPORT}),
    Reply("I added up the sales for each region and saved them in report.md. North sold the most, with 165."),
]


def trusted_code(code, job, stopped):
    """Runs TOTALS above without a sandbox, so that the recording does not need Docker."""
    assert job["code"] == TOTALS
    scope = {}
    with tempfile.TemporaryDirectory() as folder, contextlib.chdir(folder):
        exec(code, scope)
        return scope["main"](job)


def agent_report(conn, r):
    """worker-a dies while running the code, worker-b continues, and a person approves the file."""
    with tempfile.TemporaryDirectory() as folder:
        workspace = Workspace(Path(folder))
        workspace.write("sales.csv", SALES)
        handlers = make_handlers(Script(*REPLIES), workspace, make_tools(workspace, trusted_code), lambda: None)

        def work_as(worker, dies_in=None):
            claim = store.claim_run(conn, worker, 60)
            while s := store.begin_next_step(conn, claim):
                if s["name"] == dies_in:
                    expire_lease(conn, r)
                    return
                lease = Lease(60, time.monotonic())
                result = handlers[s["name"]](StepContext(
                    s["input"], s["idempotency_key"], s["attempt"], lease, float(s["cost"]),
                    lambda s=s: store.finished_steps(conn, s)))
                result = result if isinstance(result, Continue) else Continue(result)
                store.complete_step(conn, claim, s, result.output, result.next_steps)

        work_as("worker-a", dies_in="run_python")
        work_as("worker-b")
        store.resolve_approval(conn, waiting_step(conn, r), "approve", "reviewer", "looks right")
        work_as("worker-b")


PLAN = [step("read_request", kind="llm", input={"message": "My lamp arrived broken. I want my 49.90 back."}, cost=2),
        step("pay_refund", input={"to": "the customer's card", "amount": 49.9}, cost=1),
        step("write_reply", kind="llm", input={"tone": "friendly"}, cost=0.5)]
OUTPUTS = {"read_request": {"wants": "refund", "amount": 49.9, "why": "arrived broken"},
           "pay_refund": {"paid": 49.9, "reference": "R-7731"},
           "write_reply": {"text": "Sorry about the lamp! We have paid the 49.90 back to your card."}}
RISKY = [PLAN[0], PLAN[1] | {"approval": approval(summary="Pay 49.90 back to the customer", timeout_s=600)}, PLAN[2]]
SCENARIOS = {
    "waiting_approval": (RISKY, None, success),
    "worker_lost_and_resumed": (PLAN, 10, resumed),
    "handed_over": (PLAN, 10, handed_over),
    "retry_after_failure": (PLAN, 10, retry),
    "worker_crash_limit": (PLAN, None, crash_limit),
    "budget_exceeded": (PLAN, 2.5, success),
    "scripted_agent_writes_a_report": ([{"kind": "llm", "name": "agent", "cost": 1, "input": {
        "goal": "Add up sales.csv by region and save the result as report.md."}}], 10, agent_report),
    "approved": (RISKY, None, approved),
    "rejected": (RISKY, None, rejected),
    "expired": (RISKY, None, expired),
    "success": (PLAN, 10, success),
    "failed": (PLAN, 10, failed),
    "cancelled": (PLAN, 10, cancelled),
}


def export(conn) -> list[dict]:
    examples = []
    for i, (name, (steps, limit, play)) in enumerate(SCENARIOS.items()):
        title = "Sales by region" if play is agent_report else f"Refund for order A-{1055 - i}"
        run_id = store.create_run(conn, title, steps, limit)
        initial = snapshot(conn, run_id)
        play(conn, run_id)
        events = views.events(conn, run_id, 0, 1000)["items"]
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
    OUT.write_text(json.dumps(json.loads(views.to_json(examples)), indent=1) + "\n", encoding="utf-8")
    print(f"{len(examples)} examples written to {OUT}")


if __name__ == "__main__":
    main()
