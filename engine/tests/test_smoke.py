from yedican import store
from yedican.worker import Worker


def test_a_run_goes_from_queued_to_succeeded(conn, dsn):
    steps = [{"kind": "tool", "name": "double", "input": n} for n in (1, 2)]
    run_id = store.create_run(conn, "smoke", steps)

    assert Worker(dsn, {"double": lambda ctx: ctx.input * 2}).run_once()

    run = conn.execute("SELECT * FROM runs WHERE id = %s", (run_id,)).fetchone()
    assert run["status"] == "succeeded"
    outputs = conn.execute("SELECT output FROM steps WHERE run_id = %s ORDER BY index", (run_id,))
    assert [s["output"] for s in outputs] == [2, 4]
    events = conn.execute("SELECT seq, type FROM events WHERE run_id = %s ORDER BY seq", (run_id,)).fetchall()
    assert [e["seq"] for e in events] == list(range(1, run["last_seq"] + 1))
    assert [e["type"] for e in events] == [
        "run_queued", "run_started", "step_started", "step_succeeded", "step_started", "step_succeeded",
        "run_finished",
    ]
