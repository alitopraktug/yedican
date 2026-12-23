"""Write docs/examples/rescue.json: one goal, and what is saved when the worker is killed in each of its steps.

From the engine directory, with Ollama and Docker, in about five minutes:  python -m tests.record_rescue

First a real model works on the goal, and its replies are recorded with the time each took. Then the run is done once
per step, with these replies after these times, and the worker process is really killed in that step. Another worker
process notices it by the lease, and finishes. The engine, the tools, the processes and all times are real.
"""

import argparse
import json
import os
import random
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from pathlib import Path

import psycopg
from psycopg.conninfo import make_conninfo

from yedican import store, views
from yedican.agent import Workspace, make_handlers
from yedican.ollama import Ollama, Reply

from .conftest import SERVER
from .export_examples import OUT, snapshot, waiting_step
from .helpers import step_rows

RESCUE = OUT.with_name("rescue.json")
GOAL = "Add up the amounts in sales.csv for each region and save the totals as report.md."
# When the worker is killed, as a part of the time that the step took before. Short steps vary more.
LATE, EARLY, SHORT_S = 0.85, 0.3, 5
PERSON_S = 5  # until the file is approved


def sales() -> str:
    rnd = random.Random(7)
    rows = [f"{rnd.choice(['north', 'south', 'east', 'west'])},{rnd.randint(20, 900)}" for _ in range(40)]
    return "\n".join(["region,amount", *rows]) + "\n"


class Recorder:
    """The real model, with a stopwatch."""

    def __init__(self, file: Path):
        self.model, self.file = Ollama.from_env(), file

    def __call__(self, messages, tools, stopped) -> Reply:
        started = time.monotonic()
        reply = self.model(messages, tools, stopped)
        with self.file.open("a", encoding="utf-8") as f:
            f.write(json.dumps({"seconds": time.monotonic() - started, "reply": vars(reply)}) + "\n")
        return reply


class Player:
    """Gives the recorded replies, each after the time that the model needed."""

    def __init__(self, file: Path):
        self.turns = [json.loads(line) for line in file.read_text(encoding="utf-8").splitlines()]

    def __call__(self, messages, tools, stopped) -> Reply:
        turn = self.turns[sum(m["role"] == "assistant" for m in messages)]
        time.sleep(turn["seconds"])
        return Reply(**turn["reply"])


def worker_handlers() -> dict:
    replies = Path(os.environ["RESCUE_REPLIES"])
    model = Recorder(replies) if os.environ["RESCUE_MODE"] == "record" else Player(replies)
    die_in, after_s = os.environ.get("RESCUE_DIE", "-1 0").split()

    def deadly(handler):
        def handle(ctx):
            if ctx.attempt == 1 and ctx.idempotency_key.endswith(f":{die_in}"):
                threading.Timer(float(after_s), lambda: os.kill(os.getpid(), signal.SIGKILL)).start()
                time.sleep(0.001)
            return handler(ctx)
        return handle

    handlers = make_handlers(model, Workspace(Path(os.environ["RESCUE_FOLDER"])))
    return {name: deadly(handler) for name, handler in handlers.items()}


if "RESCUE_REPLIES" in os.environ:
    HANDLERS = worker_handlers()


def play(replies: Path, mode: str, die: tuple[int, float] | None = None) -> dict:
    """One run with a database, a folder and worker processes of its own."""
    name = f"yedican_rescue_{uuid.uuid4().hex[:8]}"
    with tempfile.TemporaryDirectory() as folder, psycopg.connect(SERVER, autocommit=True) as admin:
        Workspace(Path(folder)).write("sales.csv", sales())
        admin.execute(f"CREATE DATABASE {name}")
        dsn, workers, killed_at = make_conninfo(SERVER, dbname=name), [], None

        def start_worker(worker_id: str) -> None:
            env = os.environ | {"DATABASE_URL": dsn, "RESCUE_REPLIES": str(replies), "RESCUE_MODE": mode,
                                "RESCUE_FOLDER": folder}
            if die and worker_id == "worker-a":
                env["RESCUE_DIE"] = f"{die[0]} {die[1]}"
            workers.append(subprocess.Popen(
                [sys.executable, "-m", "yedican.worker", "tests.record_rescue:HANDLERS", "--id", worker_id],
                env=env, stderr=subprocess.DEVNULL))

        try:
            with store.connect(dsn) as conn:
                store.create_schema(conn)
                run_id = store.create_run(conn, "Sales by region", [
                    {"kind": "llm", "name": "agent", "cost": 1, "input": {"goal": GOAL}}], 12)
                initial = snapshot(conn, run_id)
                start_worker("worker-a")
                while not (run := views.run(conn, run_id))["finished_at"]:
                    if run["status"] == "waiting_approval":
                        time.sleep(PERSON_S)
                        step = waiting_step(conn, run_id)
                        store.resolve_approval(conn, step, "approve", "reviewer", "the totals fit")
                    if len(workers) == 1 and workers[0].poll() is not None:
                        killed_at = datetime.now(UTC)
                        start_worker("worker-b")
                    time.sleep(0.05)
                assert run["status"] == "succeeded", run["error"]
                assert die is None or len(workers) == 2, "the worker was not killed"
                return {"killed_in": die and die[0], "killed_at": killed_at, "initial": initial,
                        "events": views.events(conn, run_id, 0, 1000)["items"], "final": snapshot(conn, run_id),
                        "seconds": [(s["finished_at"] - s["started_at"]).total_seconds()
                                    for s in step_rows(conn, run_id)],
                        "report": Workspace(Path(folder)).read("report.md")}
        finally:
            for w in workers:
                w.kill()
                w.wait()
            admin.execute(f"DROP DATABASE {name} WITH (FORCE)")


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--replies", type=Path, help="use replies that were recorded before, or record them there")
    replies = p.parse_args().replies or Path(tempfile.mkdtemp()) / "replies.jsonl"
    if not replies.exists():
        print("The model works on the goal…", flush=True)
        print(play(replies, "record")["report"])
    whole = play(replies, "play")
    print(f"{len(whole['seconds'])} steps, now killing a worker in each", flush=True)

    def rescue(index: int) -> dict:
        time.sleep(4 * index)  # not all sandboxes at the same moment
        took = whole["seconds"][index]
        run = play(replies, "play", (index, took * (EARLY if took < SHORT_S else LATE)))
        assert [s["index"] for s in run["final"]["steps"] if s["attempt"] > 1] == [index], "killed in another step"
        return run

    with ThreadPoolExecutor(len(whole["seconds"])) as pool:
        runs = [whole, *pool.map(rescue, range(len(whole["seconds"])))]
    assert len({r["report"] for r in runs}) == 1
    for run in runs:
        del run["seconds"], run["report"]
    result = {"model": os.environ.get("YEDICAN_MODEL", "qwen3.5:4b"), "runs": runs}
    RESCUE.write_text(json.dumps(json.loads(views.to_json(result)), indent=1) + "\n", encoding="utf-8")
    print(f"{len(runs)} runs written to {RESCUE}")


if __name__ == "__main__":
    main()
