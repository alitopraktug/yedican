"""Rules of the state machine, checked on a real database without running workers."""

import threading
from datetime import datetime, timedelta

import psycopg
import pytest
from psycopg import sql

from yedican import store

from .helpers import approval, claim, events, expire_lease, run_row, step, step_rows, types

ERROR = {"code": "Boom", "message": "boom"}


# --- lease and fencing ---

def test_a_live_lease_cannot_be_claimed(conn):
    store.create_run(conn, "r", [step()])
    claim(conn)
    assert store.claim_run(conn, "w2", 60) is None


def test_another_worker_resumes_from_the_last_recorded_step(conn):
    run_id = store.create_run(conn, "r", [step(), step()])
    first = claim(conn, "w1")
    store.complete_step(conn, first, store.begin_next_step(conn, first), "one")
    store.begin_next_step(conn, first)
    expire_lease(conn, run_id)

    second = claim(conn, "w2")
    resumed = store.begin_next_step(conn, second)

    assert (resumed["index"], resumed["attempt"]) == (1, 2)
    assert types(conn, run_id)[-3:] == ["worker_lost", "run_resumed", "step_started"]
    assert events(conn, run_id)[-2]["data"] == {"worker_id": "w2", "attempt": 2, "from_index": 1}


@pytest.mark.parametrize("taken_over", [True, False], ids=["taken over", "only expired"])
def test_a_stale_worker_cannot_write(conn, taken_over):
    run_id = store.create_run(conn, "r", [step()])
    old = claim(conn, "w1")
    s = store.begin_next_step(conn, old)
    expire_lease(conn, run_id)
    if taken_over:
        claim(conn, "w2")
    before = (run_row(conn, run_id), step_rows(conn, run_id), events(conn, run_id))

    for write in (
        lambda: store.renew_lease(conn, old, 60),
        lambda: store.begin_next_step(conn, old),
        lambda: store.complete_step(conn, old, s, "stale"),
        lambda: store.fail_step(conn, old, s, ERROR, 3),
    ):
        with pytest.raises(store.LeaseLost):
            write()

    assert (run_row(conn, run_id), step_rows(conn, run_id), events(conn, run_id)) == before


def test_concurrent_workers_never_claim_the_same_run(conn, dsn):
    ids = {store.create_run(conn, f"r{i}", [step()]) for i in range(40)}
    claimed, start = [], threading.Barrier(8)

    def work(n):
        with store.connect(dsn) as own:
            start.wait()
            while c := store.claim_run(own, f"w{n}", 60):
                claimed.append(c.run_id)

    threads = [threading.Thread(target=work, args=(n,)) for n in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(claimed) == sorted(ids)


# --- approval ---

def waiting(conn, **fields):
    run_id = store.create_run(conn, "r", [step(approval=approval(**fields)), step()])
    assert store.begin_next_step(conn, claim(conn)) is None
    return run_id, step_rows(conn, run_id)[0]["id"]


def test_waiting_for_approval_holds_no_lease(conn):
    run_id, _ = waiting(conn)
    run = run_row(conn, run_id)
    assert (run["status"], run["worker_id"], run["lease_expires_at"]) == ("waiting_approval", None, None)
    assert store.claim_run(conn, "w2", 60) is None


def test_an_approved_step_runs_and_is_not_asked_again(conn):
    run_id, step_id = waiting(conn)
    assert store.resolve_approval(conn, step_id, "approve", "ali")
    c = claim(conn, "w2")
    s = store.begin_next_step(conn, c)
    assert s["index"] == 0
    assert store.fail_step(conn, c, s, ERROR, 3)
    assert store.begin_next_step(conn, c)["index"] == 0
    assert types(conn, run_id).count("approval_requested") == 1


def test_a_rejected_run_fails(conn):
    run_id, step_id = waiting(conn)
    assert store.resolve_approval(conn, step_id, "reject", "ali", "too risky")
    run = run_row(conn, run_id)
    assert (run["status"], run["error"]) == ("failed", {"code": "approval_rejected", "message": "too risky"})
    assert [s["status"] for s in step_rows(conn, run_id)] == ["cancelled", "cancelled"]
    assert types(conn, run_id)[-2:] == ["approval_resolved", "run_finished"]


def test_an_approval_is_decided_once(conn):
    run_id, step_id = waiting(conn)
    assert store.resolve_approval(conn, step_id, "approve", "ali")
    assert not store.resolve_approval(conn, step_id, "reject", "ali", "changed my mind")
    assert run_row(conn, run_id)["status"] == "queued"


@pytest.mark.parametrize("late_answer", [True, False])
def test_an_expired_approval_fails_the_run(conn, late_answer):
    run_id, step_id = waiting(conn)
    conn.execute("""UPDATE steps SET approval = approval || '{"expires_at": "2000-01-01T00:00:00+00:00"}'
                    WHERE id = %s""", (step_id,))
    if late_answer:
        assert not store.resolve_approval(conn, step_id, "approve", "ali")
    else:
        assert store.expire_approvals(conn) == 1
    assert run_row(conn, run_id)["error"]["code"] == "approval_expired"
    assert step_rows(conn, run_id)[0]["approval"]["decision"] == "expired"


def test_an_approval_is_not_expired_early(conn):
    run_id, _ = waiting(conn)
    assert store.expire_approvals(conn) == 0
    assert run_row(conn, run_id)["status"] == "waiting_approval"


def test_approval_has_exactly_the_contract_fields_in_utc(conn):
    keys = {"risk", "summary", "requested_at", "expires_at", "decision", "decided_by", "decided_at", "reason"}
    run_id = store.create_run(conn, "r", [step(approval=approval())])
    before = step_rows(conn, run_id)[0]["approval"]
    assert before == dict.fromkeys(keys) | {"risk": "high", "summary": "delete a file"}

    store.begin_next_step(conn, claim(conn))
    asked = events(conn, run_id)[-1]["data"]["approval"]
    assert set(asked) == keys
    times = [datetime.fromisoformat(asked[k]) for k in ("requested_at", "expires_at")]
    assert [t.utcoffset() for t in times] == [timedelta(0)] * 2
    assert timedelta(seconds=59) < times[1] - times[0] < timedelta(seconds=61)


def race(dsn, *actions):
    """Run the actions at the same moment, each on its own connection. Returns their results."""
    start, results = threading.Barrier(len(actions)), [None] * len(actions)

    def go(i):
        with store.connect(dsn) as own:
            start.wait()
            results[i] = actions[i](own)

    threads = [threading.Thread(target=go, args=(i,)) for i in range(len(actions))]
    for t in threads:
        t.start()
    for t in threads:
        t.join(20)
        assert not t.is_alive(), "deadlock"
    return results


def test_racing_answers_to_an_approval_leave_one_decision(conn, dsn):
    for _ in range(25):
        run_id, step_id = waiting(conn)
        *accepted, cancelled = race(dsn,
                                    lambda c, s=step_id: store.resolve_approval(c, s, "approve", "ali"),
                                    lambda c, s=step_id: store.resolve_approval(c, s, "reject", "veli", "no"),
                                    lambda c, r=run_id: store.cancel_run(c, r))
        log = events(conn, run_id)
        resolved = [e["data"]["decision"] for e in log if e["type"] == "approval_resolved"]
        assert len(resolved) == accepted.count(True) <= 1
        status = run_row(conn, run_id)["status"]
        assert cancelled == (status == "cancelled")
        assert status == {"reject": "failed"}.get(resolved[0] if resolved else None, "cancelled")
        assert [e["type"] for e in log].count("run_finished") == 1


def test_an_answer_racing_with_expiry_leaves_one_decision(conn, dsn):
    for _ in range(25):
        run_id, step_id = waiting(conn, timeout_s=0.01)
        race(dsn,
             lambda c, s=step_id: store.resolve_approval(c, s, "approve", "ali"),
             store.expire_approvals, store.expire_approvals)
        store.expire_approvals(conn)
        assert types(conn, run_id).count("approval_resolved") == 1
        store.cancel_run(conn, run_id)  # so that an approved run is not claimed by the next round


# --- steps that add steps ---

def test_added_steps_run_after_the_others(conn):
    run_id = store.create_run(conn, "r", [step("a", cost=1), step("b")])
    c = claim(conn)
    a = store.begin_next_step(conn, c)
    store.complete_step(conn, c, a, "chosen", [step("x", input={"n": 1}, cost=2), step("y", approval=approval())])
    names = []
    while s := store.begin_next_step(conn, c):
        names.append(s["name"])
        store.complete_step(conn, c, s, None)
    assert names == ["b", "x"]
    assert run_row(conn, run_id)["status"] == "waiting_approval"
    rows = step_rows(conn, run_id)
    assert [s["index"] for s in rows] == [0, 1, 2, 3]
    assert rows[2]["idempotency_key"] == f"{run_id}:2"
    log = events(conn, run_id)
    assert [e["type"] for e in log][3:5] == ["step_succeeded", "steps_added"]
    assert log[4]["step_id"] == a["id"]
    assert [(s["name"], s["status"], s["cost"]) for s in log[4]["data"]["steps"]] == [
        ("x", "pending", 2), ("y", "pending", 0)]


@pytest.mark.parametrize("bad", [
    {"kind": "shell"}, {"name": ""}, {"name": "a\0"}, {"cost": -1}, {"input": {1, 2}}, {"input": float("nan")},
    {"input": "\0"}, {"approval": approval(risk="none")},
], ids=str)
def test_a_step_that_cannot_be_added_leaves_nothing_behind(conn, bad):
    run_id = store.create_run(conn, "r", [step()])
    c = claim(conn)
    s = store.begin_next_step(conn, c)
    with pytest.raises(store.OutputRejected):
        store.complete_step(conn, c, s, "done", [step("fine"), step() | bad])
    assert types(conn, run_id)[-1] == "step_started"
    assert [s["status"] for s in step_rows(conn, run_id)] == ["running"]


def test_a_run_cannot_grow_without_end(conn):
    run_id = store.create_run(conn, "r", [step()] * (store.MAX_STEPS - 1))
    c = claim(conn)
    s = store.begin_next_step(conn, c)
    with pytest.raises(store.OutputRejected):
        store.complete_step(conn, c, s, None, [step(), step()])
    store.complete_step(conn, c, s, None, [step()])
    assert len(step_rows(conn, run_id)) == store.MAX_STEPS


def test_a_stale_worker_cannot_add_steps(conn):
    run_id = store.create_run(conn, "r", [step()])
    old = claim(conn)
    s = store.begin_next_step(conn, old)
    expire_lease(conn, run_id)
    claim(conn, "w2")
    with pytest.raises(store.LeaseLost):
        store.complete_step(conn, old, s, None, [step()])
    assert len(step_rows(conn, run_id)) == 1


# --- cancellation ---

@pytest.mark.parametrize("state", ["queued", "waiting_approval"])
def test_a_run_nobody_holds_is_cancelled_at_once(conn, state):
    run_id = store.create_run(conn, "r", [step()]) if state == "queued" else waiting(conn)[0]
    assert run_row(conn, run_id)["status"] == state
    store.cancel_run(conn, run_id)
    assert run_row(conn, run_id)["status"] == "cancelled"
    assert store.claim_run(conn, "w2", 60) is None


def test_a_running_run_is_cancelled_between_steps(conn):
    run_id = store.create_run(conn, "r", [step(), step()])
    c = claim(conn)
    s = store.begin_next_step(conn, c)
    store.cancel_run(conn, run_id)
    assert run_row(conn, run_id)["status"] == "running"
    store.complete_step(conn, c, s, None)
    assert store.begin_next_step(conn, c) is None
    assert run_row(conn, run_id)["status"] == "cancelled"
    assert [s["status"] for s in step_rows(conn, run_id)] == ["succeeded", "cancelled"]


def test_cancelling_survives_the_death_of_the_worker(conn):
    run_id = store.create_run(conn, "r", [step()])
    store.begin_next_step(conn, claim(conn))
    store.cancel_run(conn, run_id)
    expire_lease(conn, run_id)
    assert store.begin_next_step(conn, claim(conn, "w2")) is None
    assert run_row(conn, run_id)["status"] == "cancelled"


def test_cancelling_during_the_last_step_is_too_late(conn):
    run_id = store.create_run(conn, "r", [step()])
    c = claim(conn)
    s = store.begin_next_step(conn, c)
    store.cancel_run(conn, run_id)
    store.complete_step(conn, c, s, None)
    assert store.begin_next_step(conn, c) is None
    assert run_row(conn, run_id)["status"] == "succeeded"


def test_cancelling_a_finished_run_changes_nothing(conn):
    run_id = store.create_run(conn, "r", [step()])
    store.cancel_run(conn, run_id)
    before = types(conn, run_id)
    store.cancel_run(conn, run_id)
    assert types(conn, run_id) == before


# --- budget ---

def drive(conn, run_id):
    c = claim(conn)
    while s := store.begin_next_step(conn, c):
        store.complete_step(conn, c, s, None)
    return run_row(conn, run_id)


def test_a_budget_can_be_used_up_exactly(conn):
    run_id = store.create_run(conn, "r", [step(cost=0.1)] * 3, cost_limit=0.3)
    run = drive(conn, run_id)
    assert (run["status"], float(run["cost_used"])) == ("succeeded", 0.3)
    costs = [e["data"] for e in events(conn, run_id) if e["type"] == "step_succeeded"]
    assert costs[-1] == {"cost": 0.1, "cost_used": 0.3}


def test_a_step_over_the_budget_never_starts(conn):
    run_id = store.create_run(conn, "r", [step(cost=2), step(cost=2)], cost_limit=3)
    run = drive(conn, run_id)
    assert (run["status"], run["error"]["code"], run["cost_used"]) == ("failed", "budget_exceeded", 2)
    assert types(conn, run_id).count("step_started") == 1


def test_an_unaffordable_step_does_not_ask_for_approval(conn):
    run_id = store.create_run(conn, "r", [step(cost=2, approval=approval())], cost_limit=1)
    assert drive(conn, run_id)["error"]["code"] == "budget_exceeded"
    assert "approval_requested" not in types(conn, run_id)


def test_every_attempt_is_charged(conn):
    run_id = store.create_run(conn, "r", [step(cost=5)], cost_limit=10)
    c = claim(conn)
    store.fail_step(conn, c, store.begin_next_step(conn, c), ERROR, 9)  # a failed attempt
    store.begin_next_step(conn, c)
    expire_lease(conn, run_id)  # an attempt whose worker died
    assert run_row(conn, run_id)["cost_used"] == 10
    assert store.begin_next_step(conn, claim(conn, "w2")) is None
    assert run_row(conn, run_id)["error"]["code"] == "budget_exceeded"


# --- failures and crashes ---

def test_a_failed_step_is_tried_again_until_the_limit(conn):
    run_id = store.create_run(conn, "r", [step(), step()])
    c = claim(conn)
    assert store.fail_step(conn, c, store.begin_next_step(conn, c), ERROR, 2) is True
    assert store.fail_step(conn, c, store.begin_next_step(conn, c), ERROR, 2) is False
    run = run_row(conn, run_id)
    assert (run["status"], run["error"]) == ("failed", ERROR)
    assert [s["status"] for s in step_rows(conn, run_id)] == ["failed", "cancelled"]
    failed = [e["data"] for e in events(conn, run_id) if e["type"] == "step_failed"]
    assert [d["will_retry"] for d in failed] == [True, False]


def crash(conn, run_id, max_crashes):
    s = store.begin_next_step(conn, claim(conn), max_crashes)
    if s:
        expire_lease(conn, run_id)
    return s


def test_a_step_that_keeps_killing_workers_fails_the_run(conn):
    run_id = store.create_run(conn, "r", [step()])
    assert [bool(crash(conn, run_id, 3)) for _ in range(4)] == [True, True, True, False]
    assert run_row(conn, run_id)["error"]["code"] == "worker_crash_limit"
    assert step_rows(conn, run_id)[0]["status"] == "failed"
    assert types(conn, run_id)[-4:] == ["worker_lost", "run_resumed", "step_failed", "run_finished"]


def test_only_crashes_in_a_row_count(conn):
    run_id = store.create_run(conn, "r", [step()])
    crash(conn, run_id, 2)
    c = claim(conn)
    store.fail_step(conn, c, store.begin_next_step(conn, c, 2), ERROR, 9)
    store.begin_next_step(conn, c, 2)
    expire_lease(conn, run_id)
    assert crash(conn, run_id, 2)


# --- input checks ---

@pytest.mark.parametrize("bad", [
    {"steps": []},
    {"steps": [step(approval=approval(timeout_s=None))]},
    {"steps": [step(approval=approval(timeout_s=0))]},
    {"steps": [step(approval=approval(timeout_s=1e300))]},
    {"steps": [step(approval={"risk": "high", "summary": "no timeout"})]},
    {"steps": [step(approval=approval(risk="extreme"))]},
    {"steps": [step(approval=approval(summary=None))]},
    {"steps": [step(cost=-1)]},
    {"steps": [step(cost=float("nan"))]},
    {"steps": [step(cost=10**400)]},
    {"steps": [step()], "cost_limit": float("nan")},
    {"steps": [step()], "cost_limit": -1},
])
def test_a_bad_run_is_refused_whole(conn, bad):
    with pytest.raises(ValueError):
        store.create_run(conn, "r", **bad)
    assert conn.execute("SELECT count(*) AS n FROM runs").fetchone()["n"] == 0


# --- start and hand-over ---

def test_a_program_that_starts_does_not_wait_for_programs_that_write(conn, dsn):
    """Creating an index that exists still locks its table, and two such locks in the wrong order are a deadlock."""
    store.create_run(conn, "r", [step()])
    with store.connect(dsn) as other, other.transaction():
        other.execute("UPDATE runs SET name = name")
        conn.execute("SET lock_timeout = '1s'")
        store.create_schema(conn)


@pytest.mark.parametrize("missing", ["TABLE events", "INDEX steps_waiting"])
def test_what_is_missing_in_the_database_is_created(dsn, missing):
    kind, name = missing.split()
    with store.connect(dsn) as conn:
        conn.execute(sql.SQL(f"DROP {kind} {{}}").format(sql.Identifier(name)))
        store.create_schema(conn)
        assert conn.execute("SELECT to_regclass(%s) AS found", (name,)).fetchone()["found"] == name


def test_a_program_waits_for_a_database_that_starts_later(dsn, monkeypatch):
    calls, connect = [], store.connect

    def late(address):
        calls.append(address)
        if len(calls) < 3:
            raise psycopg.OperationalError("the database is starting")
        return connect(address)

    monkeypatch.setattr(store, "connect", late)
    monkeypatch.setattr(store.time, "sleep", lambda s: None)
    store.prepare(dsn)
    assert len(calls) == 3


def test_a_run_that_is_handed_over_continues_at_once_and_nobody_was_lost(conn):
    run_id = store.create_run(conn, "r", [step(), step()])
    first = claim(conn, "w1")
    store.complete_step(conn, first, store.begin_next_step(conn, first), "one")
    store.hand_over(conn, first)

    second = claim(conn, "w2")
    resumed = store.begin_next_step(conn, second)

    assert (second.reason, resumed["index"], resumed["attempt"], resumed["crashes"]) == ("handed_over", 1, 1, 0)
    assert types(conn, run_id)[-2:] == ["run_resumed", "step_started"]
    assert "worker_lost" not in types(conn, run_id)
    with pytest.raises(store.LeaseLost):
        store.hand_over(conn, first)


def test_a_claim_says_what_happened_before(conn):
    run_id = store.create_run(conn, "r", [step(approval=approval())])
    first = claim(conn)
    assert first.reason == "new"
    assert store.begin_next_step(conn, first) is None
    store.resolve_approval(conn, step_rows(conn, run_id)[0]["id"], "approve", "someone")
    assert claim(conn).reason == "approved"
    expire_lease(conn, run_id)
    assert claim(conn, "w2").reason == "lost"
