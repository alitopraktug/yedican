"""Small helpers that keep the engine tests readable."""

from yedican import store
from yedican.ollama import Reply


def step(name="work", **fields):
    return {"kind": "tool", "name": name, "input": None, **fields}


def approval(**fields):
    return {"risk": "high", "summary": "delete a file", "timeout_s": 60, **fields}


def run_row(conn, run_id):
    return conn.execute("SELECT * FROM runs WHERE id = %s", (run_id,)).fetchone()


def step_rows(conn, run_id):
    return conn.execute("SELECT * FROM steps WHERE run_id = %s ORDER BY index", (run_id,)).fetchall()


def events(conn, run_id):
    rows = conn.execute("SELECT * FROM events WHERE run_id = %s ORDER BY seq", (run_id,)).fetchall()
    assert [e["seq"] for e in rows] == list(range(1, run_row(conn, run_id)["last_seq"] + 1))
    return rows


def types(conn, run_id):
    return [e["type"] for e in events(conn, run_id)]


def expire_lease(conn, run_id):
    """What the others see when a worker dies: its lease runs out."""
    conn.execute("UPDATE runs SET lease_expires_at = now() - interval '1 second' WHERE id = %s", (run_id,))


def claim(conn, worker_id="w1", lease_s=60):
    c = store.claim_run(conn, worker_id, lease_s)
    assert c is not None
    return c


class Script:
    """A model that gives prepared replies, one per turn, and remembers what it was asked."""

    def __init__(self, *replies: Reply):
        self.replies, self.asked, self.tools = replies, [], []

    def __call__(self, messages, tools, stopped):
        self.asked.append(messages)
        self.tools.append([t["function"]["name"] for t in tools])
        turn = sum(m["role"] == "assistant" for m in messages)  # from the conversation: any worker may ask
        return self.replies[min(turn, len(self.replies) - 1)]
