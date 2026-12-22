"""The API against docs/API.md, on a real database. The stream tests at the end use a real server process."""

import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import httpx
import psycopg
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from websockets.exceptions import ConnectionClosed
from websockets.sync.client import connect

from yedican import store
from yedican.api import MAX_BODY, create_app
from yedican.live import POLL_S, Live
from yedican.worker import Worker

from .helpers import approval, claim, run_row, step, types

ENGINE = Path(__file__).resolve().parents[1]
NOBODY = "00000000-0000-0000-0000-000000000000"
PANEL = "http://localhost:3000"


@pytest.fixture(scope="module")
def api(dsn):
    with TestClient(create_app(dsn), base_url="http://localhost") as client:
        yield client


def work(dsn, handler=lambda ctx: {"seen": ctx.input}, **options):
    Worker(dsn, {"work": handler}, retry_delay_s=0, **options).run_once()


def waiting(conn, **fields):
    run_id = store.create_run(conn, "r", [step(approval=approval(**fields))])
    store.begin_next_step(conn, claim(conn))
    return run_id, conn.execute("SELECT id FROM steps WHERE run_id = %s", (run_id,)).fetchone()["id"]


def is_error(response, status, code=None):
    assert response.status_code == status, response.text
    error = response.json()["error"]
    assert set(error) == {"code", "message"} and error["message"]
    assert code in (None, error["code"])
    return True


# --- the contract ---

def contract_fields(name: str) -> set[str]:
    text = (ENGINE.parent / "docs" / "API.md").read_text(encoding="utf-8")
    body = re.search(rf"interface {name} \{{(.*?)\}}", text, re.S)[1]
    body = re.sub(r"//.*", "", body)
    return set(re.findall(r"(?:^|;|\n)\s*(\w+):", body))


def test_a_run_from_start_to_end_has_the_fields_of_the_contract(api, conn, dsn):
    asked = api.post("/runs", json={"name": "demo", "cost_limit": 5, "steps": [
        {"kind": "tool", "name": "work", "input": {"a": [1, None]}, "cost": 1.5},
        {"kind": "code", "name": "work", "approval": {"risk": "low", "summary": "ok?", "timeout_s": 60}}]})
    assert asked.status_code == 201
    run = asked.json()
    assert set(run) == contract_fields("Run")
    assert (run["status"], run["cost_limit"], run["last_seq"]) == ("queued", 5.0, 1)

    work(dsn)
    steps = api.get(f"/runs/{run['id']}/steps").json()
    assert all(set(s) == contract_fields("Step") for s in steps)
    assert set(steps[1]["approval"]) == contract_fields("Approval")
    assert (steps[0]["output"], steps[1]["status"]) == ({"seen": {"a": [1, None]}}, "waiting_approval")

    decided = api.post(f"/steps/{steps[1]['id']}/approval", json={"decision": "approve", "decided_by": "Ali"})
    assert decided.status_code == 200
    assert decided.json()["approval"]["decided_by"] == "Ali"

    work(dsn)
    run = api.get(f"/runs/{run['id']}").json()
    assert (run["status"], run["cost_used"]) == ("succeeded", 1.5)
    page = api.get(f"/runs/{run['id']}/events").json()
    assert [e["seq"] for e in page["items"]] == list(range(1, page["last_seq"] + 1))
    assert all(set(e) == contract_fields("Event") for e in page["items"])
    assert page["items"][0]["at"].endswith("+00:00")


def test_events_can_be_read_in_parts(api, conn, dsn):
    run_id = store.create_run(conn, "r", [step()])
    work(dsn)
    part = api.get(f"/runs/{run_id}/events", params={"after": 1, "limit": 2}).json()
    assert ([e["seq"] for e in part["items"]], part["last_seq"]) == ([2, 3], 5)


def test_pages_do_not_shift_when_new_runs_arrive(api, conn):
    ids = [store.create_run(conn, f"r{n}", [step()]) for n in range(5)]
    conn.execute("UPDATE runs SET created_at = '2026-01-01' WHERE name IN ('r1', 'r2', 'r3')")  # same time
    seen, cursor = [], None
    while True:
        page = api.get("/runs", params={"limit": 2, "cursor": cursor} if cursor else {"limit": 2}).json()
        seen += [r["id"] for r in page["items"]]
        store.create_run(conn, "newer", [step()])
        cursor = page["next_cursor"]
        if cursor is None:
            break
    assert len(seen) == 5 and set(seen) == set(ids)


def test_cancel(api, conn):
    run_id = store.create_run(conn, "r", [step()])
    assert api.post(f"/runs/{run_id}/cancel").json()["status"] == "cancelled"
    assert is_error(api.post(f"/runs/{run_id}/cancel"), 409)
    busy = store.create_run(conn, "r", [step()])
    claim(conn)
    answer = api.post(f"/runs/{busy}/cancel")
    assert (answer.status_code, answer.json()["status"]) == (202, "running")  # stops before the next step


# --- approvals ---

def test_a_second_or_late_decision_is_refused(api, conn):
    _, step_id = waiting(conn)
    no = {"decision": "reject", "decided_by": "Ali", "reason": "too risky"}
    assert api.post(f"/steps/{step_id}/approval", json=no).status_code == 200
    assert is_error(api.post(f"/steps/{step_id}/approval", json=no), 409)

    run_id, late = waiting(conn, timeout_s=0.01)
    time.sleep(0.05)
    assert is_error(api.post(f"/steps/{late}/approval", json={"decision": "approve", "decided_by": "Ali"}), 409)
    assert run_row(conn, run_id)["error"]["code"] == "approval_expired"


def test_a_rejection_needs_a_reason(api, conn):
    run_id, step_id = waiting(conn)
    for reason in (None, "", "  "):
        body = {"decision": "reject", "decided_by": "Ali", "reason": reason}
        assert is_error(api.post(f"/steps/{step_id}/approval", json=body), 422)
    assert run_row(conn, run_id)["status"] == "waiting_approval"


# --- bad requests ---

GOOD = {"name": "r", "steps": [{"kind": "tool", "name": "work"}]}


@pytest.mark.parametrize("change", [
    {"name": ""}, {"name": "x" * 201}, {"name": "nul \0"}, {"name": 5}, {"steps": []}, {"cost_limit": -1},
    {"cost_limit": 1e300}, {"extra": 1}, {"steps": GOOD["steps"] * 1001},
    {"steps": [{"kind": "shell", "name": "x"}]}, {"steps": [{"kind": "tool", "name": "x", "cost": -1}]},
    {"steps": [{"kind": "tool", "name": "x", "input": "nul \0"}]},
    {"steps": [{"kind": "tool", "name": "x", "approval": {"risk": "high", "summary": "s", "timeout_s": 0}}]},
    {"steps": [{"kind": "tool", "name": "x", "approval": {"risk": "?", "summary": "s", "timeout_s": 9}}]},
], ids=lambda c: str(c)[:40])
def test_invalid_runs_are_refused(api, conn, change):
    assert is_error(api.post("/runs", json=GOOD | change), 422)
    assert conn.execute("SELECT count(*) AS n FROM runs").fetchone()["n"] == 0


@pytest.mark.parametrize("body, status", [
    (b"{", 400), (b"", 422), (b"[" * 100_000, 400),
    (b'{"name": "\\ud800", "steps": [{"kind": "tool", "name": "x"}]}', 422),
    (b'{"name": "r", "steps": [{"kind": "tool", "name": "x", "input": NaN}]}', 422),
    (b'{"name": "r", "steps": [{"kind": "tool", "name": "x", "input": "\\ud800"}]}', 422),
    (b'{"name": "r", "steps": [{"kind": "tool", "name": "x", "input": ' + b"[" * 900 + b"]" * 900 + b"}]}", 201),
    (b'{"name": "r", "steps": [{"kind": "tool", "name": "x", "input": ' + b"[" * 20_000 + b"]" * 20_000 + b"}]}", None),
], ids=["cut off", "empty", "deep, broken", "surrogate", "NaN", "surrogate inside", "deep", "too deep"])
def test_hostile_json_never_crashes_the_server(api, conn, body, status):
    answer = api.post("/runs", content=body, headers={"content-type": "application/json"})
    if status == 201:
        assert api.get(f"/runs/{answer.json()['id']}/steps").status_code == 200
    else:
        assert is_error(answer, status or answer.status_code)
        assert answer.status_code < 500


def test_unknown_things_are_not_found(api, conn):
    for key in (NOBODY, "nope", "%00"):
        for path in (f"/runs/{key}", f"/runs/{key}/steps", f"/runs/{key}/events"):
            assert is_error(api.get(path), 404)
        assert is_error(api.post(f"/runs/{key}/cancel"), 404)
        decision = {"decision": "approve", "decided_by": "Ali"}
        assert is_error(api.post(f"/steps/{key}/approval", json=decision), 404)
    assert is_error(api.get("/nothing"), 404)
    assert is_error(api.delete("/runs"), 405)


def test_bad_paging_is_refused(api, conn):
    for limit in (0, 201, "x"):
        assert is_error(api.get("/runs", params={"limit": limit}), 422)
    for cursor in ("x", "é", "bm9wZQ==", "bm93IG5vcGU="):
        assert is_error(api.get("/runs", params={"cursor": cursor}), 400)
    assert is_error(api.get(f"/runs/{NOBODY}/events", params={"after": 2**40}), 422)


# --- who may call ---

def test_only_the_panel_may_use_the_api_from_a_browser(api, conn):
    # text/plain needs no CORS permission: a foreign page could really send this.
    evil = {"origin": "https://evil.example", "content-type": "text/plain"}
    assert is_error(api.post("/runs", content=json.dumps(GOOD), headers=evil), 403)
    assert is_error(api.post("/runs", json=GOOD, headers={"origin": "null"}), 403)
    assert conn.execute("SELECT count(*) AS n FROM runs").fetchone()["n"] == 0
    allowed = api.post("/runs", json=GOOD, headers={"origin": PANEL})
    assert (allowed.status_code, allowed.headers["access-control-allow-origin"]) == (201, PANEL)


def test_a_foreign_page_cannot_open_a_stream(api, conn):
    run_id = store.create_run(conn, "r", [step()])
    url = f"ws://localhost/runs/{run_id}/stream"
    store.cancel_run(conn, run_id)
    with api.websocket_connect(url, headers={"origin": PANEL}) as ws:
        assert [ws.receive_json()["seq"], ws.receive_json()["seq"], ws.receive()["code"]] == [1, 2, 1000]
    with pytest.raises(WebSocketDisconnect), api.websocket_connect(url, headers={"origin": "https://evil.example"}):
        pass


def test_a_foreign_host_name_is_refused(api, conn):
    assert api.get("/runs", headers={"host": "evil.example"}).status_code == 400


def test_large_bodies_are_refused_even_without_a_length(api, conn):
    big = b'{"name": "' + b"x" * MAX_BODY + b'"}'
    assert is_error(api.post("/runs", content=big), 413)
    parts = (big[i:i + 50_000] for i in range(0, len(big), 50_000))
    assert is_error(api.post("/runs", content=parts, headers={"content-type": "application/json"}), 413)


def break_database(monkeypatch, caller: str) -> threading.Event:
    """While the event is set, `caller` in live.py cannot read from the database."""
    broken, query = threading.Event(), Live._query

    async def sometimes(self, read):
        if broken.is_set() and read.__qualname__.startswith(f"Live.{caller}."):
            raise psycopg.OperationalError("down")
        return await query(self, read)

    monkeypatch.setattr(Live, "_query", sometimes)
    return broken


def test_the_poller_survives_a_database_failure(api, conn, monkeypatch):
    broken = break_database(monkeypatch, "watch")
    run_id = store.create_run(conn, "r", [step()])
    with api.websocket_connect(f"ws://localhost/runs/{run_id}/stream") as ws:
        assert ws.receive_json()["seq"] == 1
        broken.set()
        time.sleep(4 * POLL_S)
        broken.clear()
        store.cancel_run(conn, run_id)
        assert ws.receive_json()["type"] == "run_finished"
        assert ws.receive()["code"] == 1000


def test_a_stream_without_a_database_asks_the_client_to_reconnect(api, conn, monkeypatch):
    break_database(monkeypatch, "_send").set()
    run_id = store.create_run(conn, "r", [step()])
    with api.websocket_connect(f"ws://localhost/runs/{run_id}/stream") as ws:
        assert ws.receive()["code"] == 1011


# --- a real server ---

def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Server:
    def __init__(self, dsn):
        self.dsn, self.port, self.process = dsn, free_port(), None

    def start(self):
        self.process = subprocess.Popen([sys.executable, "-m", "yedican.api", "--port", str(self.port)], cwd=ENGINE,
                                        env=os.environ | {"DATABASE_URL": self.dsn})
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            try:
                return httpx.get(f"http://127.0.0.1:{self.port}/runs").raise_for_status()
            except httpx.TransportError:
                time.sleep(0.05)
        raise TimeoutError("the API did not start")

    def kill(self):
        self.process.kill()
        self.process.wait()

    def stream(self, run_id, after=0):
        return connect(f"ws://127.0.0.1:{self.port}/runs/{run_id}/stream?after={after}")


@pytest.fixture
def server(dsn):
    s = Server(dsn)
    s.start()
    yield s
    s.kill()


def follow(server, run_id, got: list, stop_at=None):
    """A client that keeps the rules of the contract. Returns the close code of the last connection."""
    while True:
        try:
            with server.stream(run_id, got[-1]["seq"] if got else 0) as ws:
                while True:
                    got.append(json.loads(ws.recv(timeout=20)))
        except ConnectionClosed as e:
            if e.rcvd and e.rcvd.code != 1011:
                return e.rcvd.code
        except OSError:
            pass
        time.sleep(0.05)


def test_the_stream_sends_the_past_then_the_present_and_ends(server, conn, dsn):
    run_id = store.create_run(conn, "r", [step(), step()])
    with server.stream(run_id) as ws:
        assert json.loads(ws.recv(timeout=5))["type"] == "run_queued"
        with pytest.raises(TimeoutError):
            ws.recv(timeout=0.6)
        work(dsn)
        got = [json.loads(m) for m in ws]
    assert [e["type"] for e in got] == types(conn, run_id)[1:]
    assert ws.close_code == 1000
    with server.stream(run_id, after=6) as again:
        assert [json.loads(m)["seq"] for m in again] == [7]
    with server.stream(NOBODY) as nothing, pytest.raises(ConnectionClosed):
        nothing.recv(timeout=5)
    assert nothing.close_code == 4404


def test_no_event_is_lost_when_the_api_dies_or_loses_its_database(server, conn, dsn):
    run_id = store.create_run(conn, "r", [step() for _ in range(40)])
    got, codes = [], []
    clients = [threading.Thread(target=lambda: codes.append(follow(server, run_id, got))),
               threading.Thread(target=lambda: codes.append(follow(server, run_id, other)))]
    other: list = []
    for c in clients:
        c.start()
    worker = threading.Thread(target=work, args=(dsn, lambda ctx: time.sleep(0.08)))
    worker.start()
    time.sleep(0.7)
    server.kill()
    seen_before = len(got)
    time.sleep(0.3)
    server.start()
    time.sleep(0.5)
    with psycopg.connect(dsn, autocommit=True) as admin:  # everybody but the worker is cut off
        cut = admin.execute("""SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity
                               WHERE datname = current_database() AND pid <> pg_backend_pid()
                               AND (query LIKE '%FROM runs WHERE id = ANY%' OR query LIKE 'SELECT seq, run_id%')"""
                            ).fetchone()[0]
    for t in (worker, *clients):
        t.join(40)
    assert 0 < seen_before < 80 and cut > 0  # both failures really happened in the middle
    assert [e["seq"] for e in got] == [e["seq"] for e in other] == list(range(1, 84))
    assert codes == [1000, 1000]


def test_the_api_recovers_after_all_its_connections_are_cut(server, conn, dsn):
    conn.execute("""SELECT pg_terminate_backend(pid) FROM pg_stat_activity
                    WHERE datname = current_database() AND pid <> pg_backend_pid()""")
    assert httpx.get(f"http://127.0.0.1:{server.port}/runs").status_code == 200


def test_the_health_check_does_not_blame_the_api_for_the_database():
    gone = create_app("postgresql://postgres@127.0.0.1:1/none?connect_timeout=1")
    with TestClient(gone, base_url="http://localhost") as client:
        assert client.get("/healthz").status_code == 200


def test_a_missing_database_is_reported_as_such():
    gone = create_app("postgresql://postgres@127.0.0.1:1/none?connect_timeout=1")
    with TestClient(gone, base_url="http://localhost") as client:
        assert is_error(client.get("/runs"), 503, "unavailable")
