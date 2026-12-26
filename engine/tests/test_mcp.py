"""An assistant's session as a worker: what the next session gets, and who may record what."""

import json
import os
import subprocess
import sys

import pytest

from yedican import store
from yedican.mcp import MAX_RESULT, Problem, Session, project_folder

from .helpers import expire_lease, step_rows, types


@pytest.fixture
def session(conn, dsn):
    opened = []

    def new(project="p", **options):
        opened.append(Session(dsn, project, **options))
        return opened[-1]

    yield new
    for s in opened:
        s.close()


def run_id(conn):
    return conn.execute("SELECT id FROM runs").fetchone()["id"]


def start(s, *steps, **more):
    return s.call("start_job", {"goal": "Ship it", "steps": list(steps), **more})


def test_a_new_session_continues_after_the_last_finished_step(conn, session):
    a = session()
    assert start(a, "one", "two", "three") == "Now step 1 of 3: one"
    assert a.call("finish_step", {"result": "made one.py"}) == "Recorded. Now step 2 of 3: two"
    a.close()  # the lease ends now, so the next session does not have to wait for it
    assert conn.execute("SELECT lease_expires_at <= clock_timestamp() AS over FROM runs").fetchone()["over"]
    text = session().call("next_step", {})
    assert text.splitlines() == [
        "Goal: Ship it", "Finished: 1 of 3 steps.", "1. one: made one.py",
        "An earlier session began the current step and did not finish it. Look at what is there.",
        "Now step 2 of 3: two", "After that: 3. three"]
    assert types(conn, run_id(conn))[-3:] == ["worker_lost", "run_resumed", "step_started"]


def test_a_session_that_was_killed_is_replaced_after_its_lease(conn, session):
    a = session(lease_s=1)
    start(a, "one")
    a._closed.set()  # no more heartbeats, and no goodbye
    assert "Now step 1 of 1: one" in session().call("next_step", {})


def test_only_one_session_works_on_a_job(conn, session):
    a, b = session(lease_s=1), session(lease_s=1)
    start(a, "one")
    assert b.call("next_step", {}) == f"Another session ({a.worker_id}) is working on this job."
    with pytest.raises(Problem, match="unfinished job"):
        start(b, "other")


def test_work_is_recorded_after_the_computer_slept(conn, session):
    a = session()
    start(a, "one", "two")
    expire_lease(conn, run_id(conn))
    assert a.call("finish_step", {"result": "done"}) == "Recorded. Now step 2 of 2: two"


def test_a_late_session_cannot_finish_a_step_of_the_one_that_took_over(conn, session):
    a, b = session(), session()
    start(a, "one", "two")
    expire_lease(conn, run_id(conn))
    b.call("next_step", {})
    b.call("finish_step", {"result": "by b"})
    expire_lease(conn, run_id(conn))
    with pytest.raises(Problem, match="another session went on"):
        a.call("finish_step", {"result": "by a"})
    assert [s["output"] for s in step_rows(conn, run_id(conn))] == ["by b", None]


def test_workers_and_other_projects_leave_the_job_alone(conn, session):
    a = session()
    start(a, "one")
    a.close()
    assert store.claim_run(conn, "w1", 60) is None
    assert session("other").call("next_step", {}) == "This project has no job yet."


def test_a_person_has_to_approve_a_marked_step(conn, session):
    a = session()
    start(a, "one", "delete the data", approve=[2])
    assert "waits until a person approves" in a.call("finish_step", {"result": "ok"})
    assert "waits until a person approves" in session().call("next_step", {})
    with pytest.raises(Problem, match="No step is held"):
        a.call("finish_step", {"result": "did it anyway"})
    step = step_rows(conn, run_id(conn))[1]
    store.resolve_approval(conn, step["id"], "approve", "me")
    assert a.call("next_step", {}).endswith("Now step 2 of 2: delete the data")


def test_the_end_of_a_job_and_added_steps(conn, session):
    a = session()
    start(a, "one")
    assert a.call("finish_step", {"result": "ok", "add_steps": ["two"]}) == "Recorded. Now step 2 of 2: two"
    assert a.call("finish_step", {"result": "ok"}) == "Recorded. No unfinished job. The last one succeeded: Ship it"
    assert start(a, "again") == "Now step 1 of 1: again"
    assert a.call("cancel_job", {}) == "The job is cancelled."
    assert "cancelled" in a.call("next_step", {})


def test_a_long_job_stays_short_and_loses_no_decision(conn, session):
    a = session()
    note = "Every 20 steps you will be asked for a summary."
    assert start(a, *[f"s{i}" for i in range(1, 401)], summary_every=20).endswith(note)
    for i in range(1, 391):
        more = {"decision": "Amounts are in cents."} if i == 12 else {}
        if i % 20 == 1 and i > 1:
            more["summary"] = f"block {i // 20}"
        a.call("finish_step", {"result": f"r{i} " + "x" * 100, **more})
    a.close()
    text = session().call("next_step", {})
    assert "Finished: 390 of 400 steps.\nDecisions, the newest last:\n- Amounts are in cents. (step 12)" in text
    assert "Steps 1-20: block 1\n" in text and "Steps 361-380: block 19\n" in text
    assert "block 19\n381. s381: r381 " in text and "\n390. s390: r390" in text
    assert "Now step 391 of 400: s391\nAfter that: 392. s392;" in text
    assert len(text) < 3000


def test_very_long_results_do_not_fill_the_session(conn, session):
    a = session()
    start(a, *[f"s{i}" for i in range(1, 16)])
    for i in range(1, 13):
        a.call("finish_step", {"result": f"r{i} " + "x" * 990})
    text = a.call("next_step", {})
    assert "Steps 1-5 are finished too: use find to read their results.\n6. s6: r6" in text and len(text) < 8500


def test_a_step_is_not_finished_without_the_summary_that_is_due(conn, session):
    a = session()
    start(a, *[f"s{i}" for i in range(1, 31)])
    for i in range(1, 20):
        assert "summary" not in a.call("finish_step", {"result": f"r{i}"})
    asked = a.call("finish_step", {"result": "r20"})
    assert "must have a summary of steps 1-20" in asked and "1. s1: r1\n" in asked
    a.close()
    b = session()  # it has not seen the results, so it gets them too
    assert "1. s1: r1\n" in b.call("next_step", {})
    for summary in ({}, {"summary": "  "}):
        with pytest.raises(Problem, match="Send this again with a summary"):
            b.call("finish_step", {"result": "r21", **summary})
    assert len([s for s in step_rows(conn, run_id(conn)) if s["status"] == "succeeded"]) == 20
    assert b.call("finish_step", {"result": "r21", "summary": "all fine"}) == "Recorded. Now step 22 of 30: s22"
    b.call("finish_step", {"result": "r22", "summary": "nobody asked"})
    assert "nobody asked" not in b.call("next_step", {})


def test_the_user_chooses_how_many_steps_share_a_summary_and_can_change_it(conn, session):
    a = session()
    start(a, *[f"s{i}" for i in range(1, 41)], summary_every=5)

    def go_on(to, **more):
        for i in range(len([s for s in step_rows(conn, run_id(conn)) if s["status"] == "succeeded"]) + 1, to + 1):
            answer = a.call("finish_step", {"result": f"r{i}", **more})
            more = {}
        return answer

    assert "summary of steps 1-5, at most 800 characters" in go_on(5)
    go_on(6, summary="first", summary_every=30)
    assert "summary of steps 6-35, at most 900 characters" in go_on(35)
    go_on(36, summary="second")
    text = a.call("next_step", {})
    assert "Steps 1-5: first\nSteps 6-35: second\n36. s36: r36" in text


@pytest.mark.parametrize("steps, every", [(21, 20), (200, 20), (400, 40), (1000, 50)])
def test_without_a_choice_it_depends_on_the_length_of_the_job(conn, session, steps, every):
    assert f"Every {every} steps" in start(session(), *["s"] * steps)


def test_older_steps_can_be_found(conn, session):
    a = session()
    start(a, *[f"s{i}" for i in range(1, 17)])
    a.call("finish_step", {"result": "Payment uses Iyzico", "decision": "Retry twice"})
    for i in range(2, 16):
        a.call("finish_step", {"result": f"file {i}"})
    assert a.call("next_step", {"find": "iyzico PAYMENT"}) == "1. s1: Payment uses Iyzico Decision: Retry twice"
    assert a.call("next_step", {"find": "3-4"}) == "3. s3: file 3\n4. s4: file 4"
    many = a.call("next_step", {"find": "file"}).splitlines()
    assert many[0] == "15. s15: file 15" and many[-1] == "4 more. Ask for less." and len(many) == 11
    assert "No finished step fits" in a.call("next_step", {"find": "stripe"})


@pytest.mark.parametrize("tool, arguments", [
    ("start_job", {"goal": "", "steps": ["a"]}), ("start_job", {"goal": "g", "steps": "abc"}),
    ("start_job", {"goal": "g", "steps": [1]}), ("start_job", {"goal": "g", "steps": ["a"], "approve": [2]}),
    ("finish_step", {"result": "x" * (MAX_RESULT + 1)}), ("finish_step", {"result": None}),
    ("finish_step", {"result": "x", "decision": "x" * 301}), ("finish_step", {"result": "x", "summary": 5}),
    ("next_step", {"find": 5}), ("start_job", {"goal": "g", "steps": ["a"], "summary_every": 4}),
    ("start_job", {"goal": "g", "steps": ["a"], "summary_every": True}), ("nothing", {})])
def test_wrong_calls_are_explained(conn, session, tool, arguments):
    with pytest.raises(Problem):
        session().call(tool, arguments)


def test_a_guessed_field_is_refused_instead_of_ignored(conn, session):
    a = session()
    start(a, "one", "two")
    with pytest.raises(Problem, match="finish_step has no step. It takes result, decision, summary, summary_every"):
        a.call("finish_step", {"step": 1, "result": "done"})
    assert step_rows(conn, run_id(conn))[0]["status"] == "running"
    assert a.call("finish_step", {"result": "done", "summary_every": 50}) == "Recorded. Now step 2 of 2: two"


def test_closing_many_sessions_does_not_fail_the_job(conn, session):
    start(session(), "one")
    for _ in range(8):
        expire_lease(conn, run_id(conn))
        assert "Now step 1" in session().call("next_step", {})


def test_a_session_in_a_subfolder_belongs_to_the_repository(tmp_path):
    (tmp_path / ".git").mkdir()
    (tmp_path / "a" / "b").mkdir(parents=True)
    assert project_folder(tmp_path / "a" / "b") == tmp_path.resolve()


def test_the_program_speaks_the_protocol_and_lets_go_at_the_end(conn, dsn, tmp_path):
    def ask(*calls):
        lines = [{"id": 0, "method": "initialize", "params": {"clientInfo": {"name": "claude"}}},
                 {"method": "notifications/initialized"}, {"id": 1, "method": "tools/list"}, {"id": 2, "method": "x"}]
        lines += [{"id": 3 + i, "method": "tools/call", "params": {"name": n, "arguments": a}}
                  for i, (n, a) in enumerate(calls)]
        done = subprocess.run([sys.executable, "-m", "yedican.mcp"], cwd=os.getcwd(), timeout=30, capture_output=True,
                              input="\n".join(json.dumps(x) for x in lines).encode(),
                              env={**os.environ, "DATABASE_URL": dsn, "YEDICAN_PROJECT": str(tmp_path),
                                   "PYTHONPATH": os.path.dirname(os.path.dirname(store.__file__))})
        return [json.loads(x) for x in done.stdout.splitlines()]

    first = ask(("start_job", {"goal": "Türkçe", "steps": ["bir"]}), ("finish_step", {"result": ""}))
    assert [r["id"] for r in first] == [0, 1, 2, 3, 4]
    assert len(first[1]["result"]["tools"]) == 4 and first[2]["error"]["code"] == -32601
    assert first[3]["result"] == {"content": [{"type": "text", "text": "Now step 1 of 1: bir"}], "isError": False}
    assert first[4]["result"]["isError"]
    assert "Goal: Türkçe" in ask(("next_step", {}))[3]["result"]["content"][0]["text"]


def test_a_database_from_before_the_queues_gets_the_column(conn, dsn):
    conn.execute("ALTER TABLE runs DROP COLUMN queue")
    store.create_schema(conn)
    store.create_run(conn, "r", [{"kind": "tool", "name": "a"}])
    assert store.claim_run(conn, "w", 60)
