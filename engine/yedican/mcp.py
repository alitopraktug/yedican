"""Lets a coding assistant such as Claude Code keep its work in YediCan, so that a new session continues it.

The session is the worker: this program holds the run while the session is open. It speaks the Model Context Protocol on
stdin and stdout, and ends with the session. Then the lease is given up, and the next session in the same project gets
the goal, the decisions, the results since the last summary and the step to go on with, not the whole history. In a long
job, a number of steps that the user chooses share a summary. The assistant writes it, and cannot finish the next step
without it.

It only talks to the database. What it returns goes to the assistant, and so to whoever runs the assistant's model.
Start it with dev/assistant.mjs. `YEDICAN_PROJECT` replaces the project folder.
"""

import json
import logging
import math
import os
import re
import sys
import threading
import time
import uuid
from pathlib import Path

import psycopg

from . import store

log = logging.getLogger("yedican.mcp")

LEASE_S = 15
MAX_RESULT = 1000  # characters: results are read again by later sessions, so they have to stay short
MAX_RESULTS = 8000  # characters of results without a summary that a new session gets
COMING = 5  # names of the steps to come
EVERY = range(5, 101)  # how many finished steps may share a summary
MAX_DECISION = 300
DECISIONS = 30  # shown to a new session. Older ones can be found.
FOUND = 10
APPROVAL_S = 7 * 24 * 3600
VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")

INSTRUCTIONS = """YediCan keeps long work across sessions. When the user asks to continue, call next_step before \
reading files. For new work with several steps, call start_job. Record every step with finish_step before you go on, \
but do not wait for its answer: send it in the same message as the first tool call of the next step. It takes result, \
and if needed decision, summary, summary_every and add_steps."""

TEXT = {"type": "string"}
TOOLS = [
    {"name": "next_step", "description": "Where the work in this project stands: goal, decisions, summaries, last "
                                         "results, step to do now. Use find for older steps before you guess or redo.",
     "inputSchema": {"type": "object", "properties": {
         "find": {"type": "string",
                  "description": "Only finished steps with these words, or a range such as 21-40."}}}},
    {"name": "start_job", "description": "Record a goal and its steps, in order. Each step should be useful alone.",
     "inputSchema": {"type": "object", "required": ["goal", "steps"], "properties": {
         "goal": TEXT, "steps": {"type": "array", "items": TEXT, "minItems": 1},
         "approve": {"type": "array", "items": {"type": "integer"},
                     "description": "Numbers of risky steps, from 1, a person must approve in the panel first."},
         "summary_every": {"type": "integer", "description":
                           "How many steps share a summary, 5 to 100. For more than 20 steps, ask the user before you "
                           "start: 20 keeps more detail, 50 costs fewer tokens. Leave it out if you cannot ask."}}}},
    {"name": "finish_step", "description": "Record that the current step is done. Send it together with the first "
                                           "tool call of the next step.",
     "inputSchema": {"type": "object", "required": ["result"], "properties": {
         "result": {"type": "string", "description": "One or two sentences: what a new session has to know."},
         "decision": {"type": "string", "description":
                      "Only if this step decided something that later steps must follow. Every new session sees it."},
         "summary": {"type": "string", "description": "Only when asked for: what those steps did and left open."},
         "summary_every": {"type": "integer", "description": "Only if the user wants to change it from here on."},
         "add_steps": {"type": "array", "items": TEXT, "description": "New steps, for the end of the job."}}}},
    {"name": "cancel_job", "description": "Drop the unfinished job. Only if the user wants that.",
     "inputSchema": {"type": "object", "properties": {}}},
]
FIELDS = {t["name"]: t["inputSchema"]["properties"] for t in TOOLS}


class Problem(Exception):
    """Something the assistant should read and act on."""


def project_folder(start: Path) -> Path:
    """The repository around `start`, so that a session in a subfolder finds the same job."""
    start = start.resolve()
    return next((p for p in (start, *start.parents) if (p / ".git").exists()), start)


def _step(title, approve: bool) -> dict:
    if not isinstance(title, str) or not title.strip():
        raise Problem("Every step must be a text.")
    approval = {"risk": "high", "summary": title, "timeout_s": APPROVAL_S} if approve else None
    return {"kind": "llm", "name": title, "input": {"task": title}, "approval": approval}


def _steps(titles, approve=()) -> list[dict]:
    if not isinstance(titles, list):
        raise Problem("Steps must be a list of texts.")
    if not isinstance(approve, list | tuple) or not all(n in range(1, len(titles) + 1) for n in approve):
        raise Problem("approve must hold numbers of steps, from 1.")
    return [_step(t, i in approve) for i, t in enumerate(titles, 1)]


def _every(n) -> int | None:
    if n is not None and (type(n) is not int or n not in EVERY):
        raise Problem(f"summary_every must be a whole number from {EVERY[0]} to {EVERY[-1]}.")
    return n


def _room(steps: int) -> int:
    """How many characters a summary of so many steps may have."""
    return max(800, 30 * steps)


def _line(s: dict) -> str:
    return f"{s['n']}. {s['name']}: {s['result']}" + (f" Decision: {s['decision']}" if s["decision"] else "")


class Session:
    def __init__(self, dsn: str, project: str, name: str = "assistant", lease_s: float = LEASE_S):
        self.dsn, self.queue, self.lease_s = dsn, f"assistant:{project}", lease_s
        self.worker_id = f"{name}-{uuid.uuid4().hex[:6]}"
        self.conn: psycopg.Connection[store.Row] | None = None
        self.claim: store.Claim | None = None
        self.step: store.Row | None = None
        self._closed = threading.Event()
        threading.Thread(target=self._heartbeat, daemon=True).start()

    def call(self, tool: str, a: dict) -> str:
        # A small model may guess the fields. Ignoring a wrong one would lose what the user asked for, without a word.
        if unknown := sorted(set(a) - set(FIELDS.get(tool, a))):
            raise Problem(f"Nothing was done: {tool} has no {', '.join(unknown)}. It takes "
                          f"{', '.join(FIELDS[tool]) or 'nothing'}. Send it again, with all that the user asked for.")
        if self.conn is None or self.conn.closed:
            self.conn = store.connect(self.dsn)
            store.create_schema(self.conn)
        store.expire_approvals(self.conn)
        if tool == "next_step":
            return self.find(a["find"]) if a.get("find") else self.next_step()
        if tool == "start_job":
            return self.start_job(a.get("goal"), a.get("steps"), a.get("approve") or [], a.get("summary_every"))
        if tool == "finish_step":
            return self.finish_step(a.get("result"), a.get("add_steps") or [], a.get("decision"), a.get("summary"),
                                    a.get("summary_every"))
        if tool == "cancel_job":
            return self.cancel_job()
        raise Problem(f"There is no tool {tool}.")

    def next_step(self) -> str:
        if not self._hold():
            return self._why_not()
        done = self._done()
        blocks = [s for s in done if s["summary"]]
        decisions = [f"- {s['decision']} (step {s['n']})" for s in done if s["decision"]]
        lines = [f"Goal: {self._run()['name']}", f"Finished: {len(done)} of {self._count()} steps."]
        if decisions:
            older = len(decisions) - DECISIONS
            lines.append("Decisions, the newest last" + (f", without {older} older ones:" if older > 0 else ":"))
            lines += decisions[-DECISIONS:]
        end = 0
        for s in blocks:
            lines.append(f"Steps {end + 1}-{s['summary_to']}: {s['summary']}")
            end = s["summary_to"]
        rest = done[end:]
        # All of them: when only the last five were shown, Claude did the work of the others again to be sure.
        room, hidden = MAX_RESULTS, len(rest)
        while hidden and (room := room - len(_line(rest[hidden - 1]))) >= 0:
            hidden -= 1
        if hidden:
            lines.append(f"Steps {end + 1}-{end + hidden} are finished too: use find to read their results.")
        lines += map(_line, rest[hidden:])
        if self.step["attempt"] > 1:
            lines.append("An earlier session began the current step and did not finish it. Look at what is there.")
        lines.append(self._now())
        coming = self.conn.execute("SELECT index, name FROM steps WHERE run_id = %s AND index > %s "
                                   "ORDER BY index LIMIT %s",
                                   (self.claim.run_id, self.step["index"], COMING)).fetchall()
        if coming:
            lines.append("After that: " + "; ".join(f"{s['index'] + 1}. {s['name']}" for s in coming))
        return "\n".join([*lines, *self._wanted(done)])

    def find(self, words) -> str:
        if not isinstance(words, str):
            raise Problem("find must be a text.")
        if not self._hold():
            return self._why_not()
        done = self._done()
        if span := re.fullmatch(r"\s*(\d{1,9})\s*(?:-\s*(\d{1,9})\s*)?", words):
            first, last = int(span[1]), int(span[2] or span[1])
            found, limit = [s for s in done if first <= s["n"] <= last], EVERY[-1]
        else:
            wanted = words.casefold().split()
            found = [s for s in done if all(w in _line(s).casefold() for w in wanted)][::-1]  # the newest first
            limit = FOUND
        if not found:
            return "No finished step fits. Try fewer or other words."
        more = [f"{len(found) - limit} more. Ask for less."] if len(found) > limit else []
        return "\n".join([*map(_line, found[:limit]), *more])

    def start_job(self, goal, titles, approve, every=None) -> str:
        if not isinstance(goal, str) or not goal.strip():
            raise Problem("A job needs a goal.")
        steps = _steps(titles, approve)
        every = _every(every) or min(50, max(20, math.ceil(len(steps) / 100) * 10))
        if steps:
            steps[0]["input"]["summary_every"] = every
        with self.conn.transaction():
            # Two sessions may try this at the same time.
            self.conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (self.queue,))
            if self._unfinished():
                raise Problem("This project has an unfinished job. Call next_step to continue it.")
            store.create_run(self.conn, goal, steps, queue=self.queue)
        if not self._hold():
            return self._why_not()
        note = f"\nEvery {every} steps you will be asked for a summary." if len(steps) > every else ""
        return self._now() + note

    def finish_step(self, result, added, decision=None, summary=None, every=None) -> str:
        if not isinstance(result, str) or not result.strip():
            raise Problem("Say in one or two sentences what was done.")
        every = _every(every)
        for name, text, limit in (("result", result, MAX_RESULT), ("decision", decision or "", MAX_DECISION),
                                  ("summary", summary or "", _room(EVERY[-1]))):
            if not isinstance(text, str):
                raise Problem(f"The {name} must be a text.")
            if len(text) > limit:
                raise Problem(f"The {name} has {len(text)} characters, at most {limit} are kept. Shorten it.")
        steps, mine = _steps(added), self.step
        if mine is None:
            raise Problem("No step is held by this session. Call next_step first.")
        if not self._hold():
            raise Problem("Not recorded. " + self._why_not())
        # The lease may have run out, for example while the computer slept. If nobody finished the step meanwhile, the
        # work is still ours to record.
        if self.step["id"] != mine["id"]:
            raise Problem("Not recorded: another session went on with this job. " + self._now())
        due = self._due(done := self._done())
        summary = (summary or "").strip()
        if due and not summary:
            raise Problem("Not recorded. Send this again with a summary.\n" + "\n".join(self._wanted(done)))
        output = {"result": result, "decision": decision, "summary_every": every}
        if due:
            output |= {"summary": summary, "summary_to": due[-1]["n"]}
        output = {k: v for k, v in output.items() if v}
        store.complete_step(self.conn, self.claim, self.step, output if len(output) > 1 else result, steps)
        self.step = None
        if not self._hold():
            return "Recorded. " + self._why_not()
        return "\n".join(["Recorded. " + self._now(), *self._wanted(self._done())])

    def cancel_job(self) -> str:
        run = self._unfinished()
        if run is None:
            return "There is no unfinished job."
        if run["status"] == "running" and not self._hold():
            return self._why_not()
        store.cancel_run(self.conn, run["id"])
        if self.claim:
            store.begin_next_step(self.conn, self.claim)  # this is where a running job ends
        self.claim = self.step = None
        return "The job is cancelled."

    def close(self) -> None:
        """Let the next session continue at once instead of after the lease."""
        self._closed.set()
        try:
            if self.claim:
                store.renew_lease(self.conn, self.claim, 0)
        except (store.LeaseLost, psycopg.Error):
            pass

    def _hold(self) -> bool:
        """Make sure that we hold the job of this project and one step of it. False if that is not possible."""
        if self.claim:
            try:
                store.renew_lease(self.conn, self.claim, self.lease_s)
            except store.LeaseLost:
                self.claim = self.step = None
        if self.claim is None:
            self.claim, self.step = self._take(), None
        if self.claim and self.step is None:
            # Closing a session in the middle of a step is normal here, however often: never give up because of it.
            self.step = store.begin_next_step(self.conn, self.claim, max_crashes=sys.maxsize)
            if self.step is None:
                self.claim = None
        return self.claim is not None

    def _take(self) -> store.Claim | None:
        """Claim the job. If someone holds it, wait until that session renews its lease, or loses it."""
        lease = None
        while True:
            claim = store.claim_run(self.conn, self.worker_id, self.lease_s, self.queue)
            run = None if claim else self._unfinished()
            if claim or run is None or run["status"] != "running":
                return claim
            if lease is not None and run["lease_expires_at"] != lease:
                return None
            lease = run["lease_expires_at"]
            time.sleep(min(0.25, self.lease_s / 10))

    def _heartbeat(self) -> None:
        conn = None
        while not self._closed.wait(self.lease_s / 3):
            claim = self.claim
            if claim is None:
                continue
            try:
                conn = conn or store.connect(self.dsn)
                store.renew_lease(conn, claim, self.lease_s)
            except store.LeaseLost:
                pass  # the next call finds out
            except psycopg.Error as e:
                log.warning("heartbeat failed, trying again: %s", e)
                conn = None

    def _run(self) -> store.Row:
        return self.conn.execute("SELECT * FROM runs WHERE id = %s", (self.claim.run_id,)).fetchone()

    def _count(self) -> int:
        return self.conn.execute("SELECT count(*) AS n FROM steps WHERE run_id = %s", (self.claim.run_id,)
                                 ).fetchone()["n"]

    def _unfinished(self) -> store.Row | None:
        return self.conn.execute("SELECT * FROM runs WHERE queue = %s AND finished_at IS NULL", (self.queue,)
                                 ).fetchone()

    def _done(self) -> list[dict]:
        """The finished steps. An output is a text, or an object if it has more than the result."""
        return [{"n": s["index"] + 1, "name": s["name"], "decision": None, "summary": None,
                 "summary_every": (s["input"] or {}).get("summary_every")}
                | (s["output"] if isinstance(s["output"], dict) else {"result": s["output"]})
                for s in store.finished_steps(self.conn, self.step)]

    def _due(self, done: list[dict]) -> list[dict]:
        """The oldest steps that need a summary now."""
        end = max((s["summary_to"] for s in done if s["summary"]), default=0)
        every = next((s["summary_every"] for s in reversed(done) if s["summary_every"]), 20)
        return done[end:end + every] if len(done) >= end + every else []

    def _wanted(self, done: list[dict]) -> list[str]:
        """The request for a summary, with what it is about: a new session has not seen these steps."""
        if not (due := self._due(done)):
            return []
        return [f"Your next finish_step must have a summary of steps {due[0]['n']}-{due[-1]['n']}, at most "
                f"{_room(len(due))} characters: what was done, what is still open or failed. Their results:",
                *map(_line, due)]

    def _now(self) -> str:
        return f"Now step {self.step['index'] + 1} of {self._count()}: {self.step['name']}"

    def _why_not(self) -> str:
        run = self._unfinished()
        if run is None:
            last = self.conn.execute(
                "SELECT name, status, error FROM runs WHERE queue = %s ORDER BY created_at DESC LIMIT 1", (self.queue,)
            ).fetchone()
            if last is None:
                return "This project has no job yet."
            reason = f" ({last['error']['message']})" if last["error"] else ""
            return f"No unfinished job. The last one {last['status']}{reason}: {last['name']}"
        if run["status"] == "waiting_approval":
            step = self.conn.execute("SELECT * FROM steps WHERE run_id = %s AND status = 'waiting_approval'",
                                     (run["id"],)).fetchone()
            return (f"Step {step['index'] + 1} waits until a person approves it in the panel: {step['name']}. Tell the "
                    "user. Do not do it and do not approve it yourself.")
        return f"Another session ({run['worker_id']}) is working on this job."


def answer(session: Session, request: dict) -> dict | None:
    """The result for one JSON-RPC request, or None for a method we do not know."""
    method, params = request.get("method"), request.get("params") or {}
    if method == "initialize":
        asked = params.get("protocolVersion")
        session.worker_id = f"{(params.get('clientInfo') or {}).get('name', 'assistant')}-{uuid.uuid4().hex[:6]}"
        return {"protocolVersion": asked if asked in VERSIONS else VERSIONS[0], "capabilities": {"tools": {}},
                "serverInfo": {"name": "yedican", "version": "1"}, "instructions": INSTRUCTIONS}
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": TOOLS}
    if method != "tools/call":
        return None
    try:
        text, failed = session.call(params.get("name"), params.get("arguments") or {}), False
    except (Problem, ValueError, store.OutputRejected) as e:
        text, failed = str(e), True
    except store.LeaseLost:
        text, failed = "Not recorded: another session has this job now. Call next_step.", True
    except psycopg.Error as e:
        log.warning("%s", e)
        session.conn = None
        text, failed = "Not recorded: the database of YediCan does not answer.", True
    return {"content": [{"type": "text", "text": text}], "isError": failed}


def main() -> None:
    logging.basicConfig(level=logging.WARNING)  # to stderr: stdout belongs to the protocol
    project = os.environ.get("YEDICAN_PROJECT") or os.path.normcase(project_folder(Path.cwd()))
    session = Session(os.environ["DATABASE_URL"], project)
    try:
        for line in sys.stdin.buffer:  # bytes: Windows would use another encoding for text
            try:
                request = json.loads(line)
            except ValueError:
                continue
            if not isinstance(request, dict) or "id" not in request:
                continue  # a notification
            result = answer(session, request)
            body = {"result": result} if result is not None else {"error": {"code": -32601, "message": "unknown"}}
            sys.stdout.buffer.write(json.dumps({"jsonrpc": "2.0", "id": request["id"]} | body).encode() + b"\n")
            sys.stdout.buffer.flush()
    finally:
        session.close()


if __name__ == "__main__":
    main()
