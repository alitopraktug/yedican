"""What Prometheus gets to see."""

import re
import time

import httpx
import pytest
from fastapi.testclient import TestClient
from prometheus_client import generate_latest
from psycopg_pool import ConnectionPool

from yedican import metrics, store
from yedican.api import create_app
from yedican.worker import Worker

from .helpers import approval, claim, expire_lease, step


@pytest.fixture(scope="module")
def api(dsn):
    with TestClient(create_app(dsn), base_url="http://localhost") as client:
        yield client


def value(name: str, **labels) -> float:
    return metrics.REGISTRY.get_sample_value(name, labels) or 0


def test_the_api_counts_the_runs_in_the_database(api, conn):
    for name in ("queued", "running", "waiting"):
        store.create_run(conn, name, [step(approval=approval() if name == "waiting" else None)])
    conn.execute("UPDATE runs SET created_at = now() - interval '1 hour' WHERE name <> 'queued'")
    store.begin_next_step(conn, claim(conn))
    store.begin_next_step(conn, claim(conn))
    assert {s: value("yedican_runs", status=s) for s in metrics.STATUSES} == {
        "queued": 1, "running": 1, "waiting_approval": 1, "succeeded": 0, "failed": 0, "cancelled": 0}
    assert value("yedican_database_up") == 1


def test_a_run_waits_from_the_moment_it_could_be_picked_up(api, conn):
    waiting = lambda: (value("yedican_runs_without_worker"), value("yedican_longest_wait_seconds"))  # noqa: E731
    assert waiting() == (0, 0)
    run_id = store.create_run(conn, "r", [step(approval=approval())])
    conn.execute("UPDATE events SET at = now() - interval '50 seconds'")
    n, seconds = waiting()
    assert n == 1 and 50 <= seconds < 55

    store.begin_next_step(conn, claim(conn))
    assert waiting() == (0, 0)  # for a person, not for a worker
    conn.execute("UPDATE events SET at = now() - interval '50 seconds'")
    step_id = conn.execute("SELECT id FROM steps").fetchone()["id"]
    store.resolve_approval(conn, step_id, "approve", "someone")
    n, seconds = waiting()
    assert n == 1 and seconds < 5  # since the approval, not since the run was created

    claim(conn)
    assert waiting() == (0, 0)
    expire_lease(conn, run_id)
    n, seconds = waiting()
    assert n == 1 and 1 <= seconds < 5

    assert value("yedican_workers_lost_total") == 0  # nobody has noticed yet
    claim(conn)
    assert value("yedican_workers_lost_total") == 1


def test_without_a_database_the_other_metrics_are_still_there():
    pool = ConnectionPool("postgresql://postgres@127.0.0.1:1/none", min_size=0, max_size=1, timeout=0.3, open=True)
    with pool:
        started = time.monotonic()
        found = [(m.name, [s.value for s in m.samples]) for m in metrics.Runs(pool).collect()]
    assert found == [("yedican_database_up", [0])]
    assert time.monotonic() - started < 5


def test_requests_are_grouped_by_route_and_not_by_address(api, conn):
    run_id = store.create_run(conn, "r", [step()])
    labels = {"method": "GET", "route": "/runs/{run_id}", "status": "200"}
    before = value("yedican_http_seconds_count", **labels)
    api.get(f"/runs/{run_id}")
    api.get("/no/such/address")
    api.request("BREW", "/runs")
    assert value("yedican_http_seconds_count", **labels) == before + 1
    text = generate_latest(metrics.REGISTRY).decode()
    assert run_id not in text and "such" not in text and "BREW" not in text


def test_workers_measure_steps_and_say_why_they_took_a_run(conn, dsn):
    def sample():
        return [value("yedican_step_seconds_count", step="work", outcome="succeeded"),
                value("yedican_step_seconds_count", step="unknown", outcome="failed"),
                value("yedican_claims_total", reason="new"), value("yedican_claims_total", reason="lost")]

    before = sample()
    worker = Worker(dsn, {"work": lambda ctx: None}, max_failures=1)
    lost = store.create_run(conn, "lost", [step()])
    claim(conn)
    expire_lease(conn, lost)
    worker.run_once()
    store.create_run(conn, "typo", [step("wrok")])
    worker.run_once()
    assert [b - a for a, b in zip(before, sample(), strict=True)] == [1, 1, 1, 1]
    assert "wrok" not in generate_latest(metrics.REGISTRY).decode()


def test_the_metrics_have_an_address_of_their_own():
    server, thread = metrics.serve("127.0.0.1:0")
    try:
        text = httpx.get(f"http://127.0.0.1:{server.server_port}/metrics").text
        assert re.search(r'^yedican_claims_total\{reason="handed_over"\} ', text, re.MULTILINE)
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
