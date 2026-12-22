"""The whole system for trying the panel: a database of its own, the API and two workers that sometimes die.

From the engine directory, with the panel running:  python -m tests.play

It needs neither Docker nor a model. The agent's decisions are prepared (see export_examples.py), and the only code it
runs is ours. Everything else is real: a worker that dies kills its own process, and another one takes over.
"""

import argparse
import contextlib
import os
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

import psycopg
from psycopg.conninfo import make_conninfo

from yedican import store
from yedican.agent import Workspace, make_handlers, make_tools
from yedican.worker import Handler, Worker

from .conftest import SERVER
from .crash_handlers import die
from .export_examples import REPLIES, SALES, trusted_code
from .helpers import Script, approval, step

LEASE_S = 2

RUNS = [
    {"name": "Sales report", "cost_limit": 10, "steps": [
        {"kind": "llm", "name": "agent", "cost": 1,
         "input": {"goal": "Add up sales.csv by region and save the result as report.md."}}]},
    {"name": "Tidy up", "cost_limit": 5, "steps": [
        step("work", kind="llm", cost=1, input={"say": "Three old files found"}),
        step("work", kind="tool", cost=1, input={"say": "Deleted", "dies": 2},
             approval=approval(summary="Delete 3 old files", timeout_s=600)),
        step("work", kind="code", cost=0.5, input={"say": "Done"})]},
]


def make_play_handlers(folder: Path, pace_s: float) -> dict[str, Handler]:
    """The agent, and a step "work" for everything else. Its input: say, and optionally seconds, dies, fails."""
    workspace = Workspace(folder)
    tools = make_tools(workspace, trusted_code)
    agent = make_handlers(Script(*REPLIES), workspace, tools, lambda: None)

    def slowly(name: str, handler: Handler) -> Handler:
        def slow(ctx):
            time.sleep(pace_s)  # so that a person can follow
            if name == "run_python" and ctx.attempt == 1:
                die(name)
            return handler(ctx)
        return slow

    def work(ctx):
        time.sleep(ctx.input.get("seconds", pace_s))
        if ctx.attempt <= ctx.input.get("dies", 0):
            die("work")
        if ctx.attempt <= ctx.input.get("fails", 0):
            raise RuntimeError("the service did not answer")
        return {"said": ctx.input["say"]}

    return {name: slowly(name, handler) for name, handler in agent.items()} | {"work": work}


def run_worker(worker_id: str, folder: str, pace_s: float) -> None:
    with contextlib.suppress(KeyboardInterrupt):
        Worker(os.environ["DATABASE_URL"], make_play_handlers(Path(folder), pace_s), worker_id=worker_id,
               lease_s=LEASE_S, max_crashes=3).run_forever()


def serve(dsn: str, folder: str, port: int, origin: str, pace_s: float) -> None:
    env = {**os.environ, "DATABASE_URL": dsn}

    def start(*command: str, **options) -> subprocess.Popen:
        return subprocess.Popen([sys.executable, "-m", *command], env=env, **options)

    def start_worker(number: int) -> subprocess.Popen:
        print(f"worker-{number} starts", flush=True)
        return start("tests.play", "--worker", f"worker-{number}", "--folder", folder, "--pace", str(pace_s))

    Workspace(Path(folder)).write("sales.csv", SALES)
    api = start("yedican.api", "--port", str(port), "--origin", origin,
                stdout=subprocess.DEVNULL)  # one line per request, and the panel asks every few seconds
    workers = [start_worker(1), start_worker(2)]
    started = 2
    try:
        print(f"Open {origin} and stop everything here with Ctrl+C.", flush=True)
        while api.poll() is None:
            time.sleep(0.2)
            for i, w in enumerate(workers):
                if w.poll() is not None:
                    started += 1
                    workers[i] = start_worker(started)
        raise SystemExit("the API has stopped")
    finally:
        for process in [api, *workers]:
            process.terminate()
        for process in [api, *workers]:
            process.wait()


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=8000)
    p.add_argument("--origin", default="http://localhost:3000", help="address of the panel")
    p.add_argument("--pace", type=float, default=2, help="seconds that a step takes")
    p.add_argument("--empty", action="store_true", help="start without runs")
    p.add_argument("--worker", help=argparse.SUPPRESS)
    p.add_argument("--folder", help=argparse.SUPPRESS)
    a = p.parse_args()
    if a.worker:
        return run_worker(a.worker, a.folder, a.pace)

    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))  # clean up then too
    name = f"yedican_play_{uuid.uuid4().hex[:8]}"
    with (contextlib.suppress(KeyboardInterrupt), tempfile.TemporaryDirectory() as folder,
          psycopg.connect(SERVER, autocommit=True) as admin):
        admin.execute(f"CREATE DATABASE {name}")
        try:
            dsn = make_conninfo(SERVER, dbname=name)
            with store.connect(dsn) as conn:
                store.create_schema(conn)
                for run in [] if a.empty else RUNS:
                    store.create_run(conn, **run)
            serve(dsn, folder, a.port, a.origin, a.pace)
        finally:
            admin.execute(f"DROP DATABASE {name} WITH (FORCE)")


if __name__ == "__main__":
    main()
