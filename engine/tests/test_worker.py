"""The worker loop: what handlers, lost leases and lost connections do to a run."""

import threading
import time
import uuid
from datetime import UTC, datetime

import psycopg
import pytest
from psycopg.conninfo import make_conninfo

from yedican import store
from yedican.worker import Lease, Worker

from .conftest import SERVER
from .helpers import approval, run_row, step, step_rows, types


def worker(dsn, work, **options):
    return Worker(dsn, {"work": work}, **{"retry_delay_s": 0.01, **options})


def wait_until(condition, timeout_s=10):
    deadline = time.monotonic() + timeout_s
    while not condition():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.02)


def test_a_handler_error_is_retried_with_the_same_key(conn, dsn):
    run_id = store.create_run(conn, "r", [step()])
    keys = []

    def work(ctx):
        keys.append(ctx.idempotency_key)
        if len(keys) < 3:
            raise RuntimeError("not yet")
        return "done"

    worker(dsn, work).run_once()
    assert run_row(conn, run_id)["status"] == "succeeded"
    assert keys == [f"{run_id}:0"] * 3


def nested(depth):
    value = []
    for _ in range(depth):
        value = [value]
    return value


@pytest.mark.parametrize("output", [{1, 2}, float("nan"), "a\x00b", "\ud800", nested(20_000)],
                         ids=["not json", "nan", "nul", "lone surrogate", "too deep"])
def test_an_output_that_cannot_be_stored_is_a_failure_not_a_crash(conn, dsn, output):
    run_id = store.create_run(conn, "r", [step()])
    worker(dsn, lambda ctx: output, max_failures=2).run_once()
    run = run_row(conn, run_id)
    assert (run["status"], run["error"]["code"]) == ("failed", "OutputRejected")
    assert step_rows(conn, run_id)[0]["failures"] == 2


@pytest.mark.parametrize("message", ["bad \x00 byte", "bad \ud800 surrogate"], ids=["nul", "surrogate"])
def test_an_error_message_that_cannot_be_stored_is_cleaned(conn, dsn, message):
    def work(ctx):
        raise RuntimeError(message)

    run_id = store.create_run(conn, "r", [step()])
    worker(dsn, work, max_failures=1).run_once()
    assert run_row(conn, run_id)["error"]["code"] == "RuntimeError"


def test_a_failed_run_is_not_reported_as_a_lost_lease(conn, dsn, caplog):
    caplog.set_level("INFO")
    run_id = store.create_run(conn, "r", [step()])
    worker(dsn, lambda ctx: 1 / 0, max_failures=1).run_once()
    assert run_row(conn, run_id)["error"]["code"] == "ZeroDivisionError"
    assert "lost the lease" not in caplog.text


def test_the_heartbeat_keeps_a_long_step_alive(conn, dsn):
    run_id = store.create_run(conn, "r", [step()])
    worker(dsn, lambda ctx: time.sleep(1.5), lease_s=0.6).run_once()
    assert run_row(conn, run_id)["status"] == "succeeded"
    assert step_rows(conn, run_id)[0]["attempt"] == 1


def test_output_of_a_handler_that_saw_a_lost_lease_is_dropped(conn, dsn, monkeypatch):
    def broken(*args):
        raise psycopg.OperationalError("network down")

    def work(ctx):
        wait_until(lambda: ctx.lease.lost)
        # The database would still accept a write: only the worker's own view is lost.
        conn.execute("UPDATE runs SET lease_expires_at = now() + interval '1 minute'")
        return "partial"

    run_id = store.create_run(conn, "r", [step()])
    monkeypatch.setattr(store, "renew_lease", broken)
    worker(dsn, work, lease_s=0.6).run_once()
    assert (run_row(conn, run_id)["status"], step_rows(conn, run_id)[0]["output"]) == ("running", None)


def test_a_short_heartbeat_failure_does_not_lose_the_lease(conn, dsn, monkeypatch):
    real, calls = store.renew_lease, []

    def flaky(*args):
        calls.append(1)
        if len(calls) == 1:
            raise psycopg.OperationalError("blip")
        real(*args)

    run_id = store.create_run(conn, "r", [step()])
    monkeypatch.setattr(store, "renew_lease", flaky)
    worker(dsn, lambda ctx: time.sleep(1.5), lease_s=0.9).run_once()
    assert run_row(conn, run_id)["status"] == "succeeded"


def test_a_lease_once_seen_as_lost_stays_lost():
    lease = Lease(0.01, time.monotonic())
    assert not Lease(60, time.monotonic()).lost
    time.sleep(0.05)
    assert lease.lost
    lease.extend(time.monotonic() + 60)
    assert lease.lost


@pytest.fixture
def background(dsn):
    """Run a worker loop in a thread and stop it at the end of the test."""
    started = []

    def start(w):
        t = threading.Thread(target=w.run_forever, kwargs={"idle_s": 0.05}, daemon=True)
        started.append((w, t))
        t.start()
        return w

    yield start
    for w, _ in started:
        w.stop()
    for _, t in started:
        t.join(10)
        assert not t.is_alive()


def test_a_dropped_connection_does_not_end_the_worker(conn, dsn, background):
    w = background(worker(dsn, lambda ctx: None, reconnect_delay_s=0.05))
    wait_until(lambda: w.conn is not None)
    conn.execute("SELECT pg_terminate_backend(%s)", (w.conn.info.backend_pid,))
    run_id = store.create_run(conn, "r", [step()])
    wait_until(lambda: run_row(conn, run_id)["status"] == "succeeded")


def test_approvals_expire_while_every_worker_is_busy(conn, dsn, background):
    release = threading.Event()
    waiting = store.create_run(conn, "r", [step(approval=approval(timeout_s=0.3))])
    busy = store.create_run(conn, "busy", [step()])
    background(worker(dsn, lambda ctx: release.wait(20), lease_s=0.9))
    try:
        wait_until(lambda: run_row(conn, waiting)["status"] == "failed")
        assert run_row(conn, busy)["status"] == "running"
    finally:
        release.set()
    assert "approval_resolved" in types(conn, waiting)


def test_a_stuck_step_is_given_up_and_ends_at_the_crash_limit(conn, dsn):
    release, stuck = threading.Event(), []
    run_id = store.create_run(conn, "r", [step()])

    def attempt():
        w = worker(dsn, lambda ctx: release.wait(20), lease_s=0.6, step_timeout_s=0.3, max_crashes=2,
                   on_stuck=lambda: stuck.append(1))
        t = threading.Thread(target=w.run_once)
        t.start()
        return t

    threads = []
    try:
        for n in (1, 2):
            threads.append(attempt())
            wait_until(lambda n=n: len(stuck) == n)
            wait_until(lambda: run_row(conn, run_id)["lease_expires_at"] < datetime.now(UTC))
        threads.append(attempt())
        wait_until(lambda: run_row(conn, run_id)["status"] == "failed")
    finally:
        release.set()
        for t in threads:
            t.join(10)
    assert run_row(conn, run_id)["error"]["code"] == "worker_crash_limit"


def test_a_worker_that_is_stopped_finishes_its_step_and_hands_the_run_over(conn, dsn):
    run_id = store.create_run(conn, "r", [step(), step()])
    w = worker(dsn, lambda ctx: w.stop())
    w.run_forever()
    assert [s["status"] for s in step_rows(conn, run_id)] == ["succeeded", "pending"]
    worker(dsn, lambda ctx: None).run_once()
    assert run_row(conn, run_id)["status"] == "succeeded"
    assert "worker_lost" not in types(conn, run_id)


def test_a_worker_waits_until_the_tables_exist():
    name = f"yedican_test_{uuid.uuid4().hex[:8]}"
    with psycopg.connect(SERVER, autocommit=True) as admin:
        admin.execute(f"CREATE DATABASE {name}")
        try:
            late = make_conninfo(SERVER, dbname=name)
            w = worker(late, lambda ctx: None, reconnect_delay_s=0.05)
            t = threading.Thread(target=w.run_forever, daemon=True)
            t.start()
            time.sleep(0.3)
            with store.connect(late) as conn:
                store.create_schema(conn)
                run_id = store.create_run(conn, "r", [step()])
                wait_until(lambda: run_row(conn, run_id)["status"] == "succeeded")
            w.stop()
            t.join(10)
        finally:
            admin.execute(f"DROP DATABASE {name} WITH (FORCE)")
