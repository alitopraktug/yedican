"""Crash test: kill, stop, freeze and disconnect real workers, then check that nothing was lost or repeated.

From the engine directory:  python -m tests.crash --kills 1000 [--seed N]

The seed fixes what is planned: the runs, where workers kill themselves, whom and when the test strikes.
It cannot fix how the operating system interleaves the processes, so repeating a seed repeats the plan,
not the exact history.
"""

import argparse
import json
import os
import random
import subprocess
import sys
import tempfile
import time
import uuid
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

import psutil
import psycopg
from psycopg.conninfo import make_conninfo

from yedican import store

from .conftest import SERVER
from .crash_handlers import TARGET_SCHEMA

ENGINE = Path(__file__).resolve().parent.parent
LEASE_S = 1.5
# What the test does to its victims, over and over in this order. A freeze lasts longer than the lease.
STRIKES = ["kill", "kill", "cut", "kill", "freeze"]
if sys.platform != "win32":  # Windows cannot ask a process to stop, only end it
    STRIKES.append("stop")


@dataclass
class Report:
    seed: int
    kills: Counter = field(default_factory=Counter)
    freezes: int = 0
    cuts: int = 0               # database connections of a worker closed by the server
    stops: int = 0              # workers asked to stop, that handed their run over
    lost_leases: int = 0        # times a worker noticed that its run was gone
    runs: int = 0
    steps: int = 0
    added_steps: int = 0        # by steps that decide how the run goes on
    repeated_decisions: int = 0
    repeated_requests: int = 0  # the target was asked again for an effect it already had
    seconds: float = 0
    violations: list[str] = field(default_factory=list)

    def __str__(self) -> str:
        data = vars(self) | {"kills": dict(self.kills), "total_kills": self.kills.total(),
                             "seconds": round(self.seconds, 1), "violations": self.violations[:20],
                             "total_violations": len(self.violations)}
        return json.dumps(data, indent=2)


class Process:
    """One worker process. Its id is new after every restart."""

    def __init__(self, env: dict[str, str], logs: Path):
        self.id = f"w-{uuid.uuid4().hex[:8]}"
        self.log = logs / self.id
        self.killed = False
        self.stopped = False
        self.undisturbed = True  # until its connection is cut or it is frozen: then it may lose its run
        self.frozen_until: float | None = None
        python, env = sys.executable, env | {"PGAPPNAME": self.id}  # to find its connections
        if sys.platform == "win32" and sys.prefix != sys.base_prefix:
            # python.exe of a Windows venv only starts the real one: freezing it would freeze nothing.
            python, env["__PYVENV_LAUNCHER__"] = sys._base_executable, sys.executable
        with self.log.open("wb") as out:
            self.popen = subprocess.Popen(
                [python, "-m", "yedican.worker", "tests.crash_handlers:HANDLERS", "--id", self.id,
                 "--lease", str(LEASE_S), "--max-crashes", "1000000"],
                cwd=ENGINE, env=env, stdout=out, stderr=out)

    def kill(self) -> None:
        self.killed = True
        self.popen.kill()

    def freeze(self, seconds: float) -> bool:
        """False if the worker was killing itself at this very moment."""
        try:
            psutil.Process(self.popen.pid).suspend()
        except psutil.Error:  # Windows reports a dying process as "access denied", not as gone
            self.popen.wait(timeout=5)  # raises if it is alive after all, because then the error is real
            return False
        self.frozen_until, self.undisturbed = time.monotonic() + seconds, False
        return True

    def thaw(self) -> None:
        self.frozen_until = None
        try:
            psutil.Process(self.popen.pid).resume()
        except psutil.Error:
            self.popen.wait(timeout=5)


class CrashTest:
    def __init__(self, engine_url: str, target_url: str, *, kills: int, seed: int, workers: int,
                 target_honours_keys: bool):
        self.goal, self.rnd, self.report = kills, random.Random(seed), Report(seed)
        self.conn = store.connect(engine_url)
        self.env = os.environ | {
            "DATABASE_URL": engine_url, "TARGET_URL": target_url, "CRASH_SEED": str(seed)}
        if not target_honours_keys:
            self.env["TARGET_IGNORES_KEYS"] = "1"
        self.n_workers = workers
        self.workers: list[Process] = []
        self.strikes = 0
        self.created: dict[str, list] = {}  # the steps each run started with
        self.stopped: set[str] = set()  # workers that had every chance to hand their run over

    def execute(self, logs: Path) -> None:
        self.workers = [Process(self.env, logs) for _ in range(self.n_workers)]
        deadline = time.monotonic() + 60 + 2 * self.goal
        next_strike = 0.0
        try:
            while True:
                now = time.monotonic()
                self._replace_dead(logs)
                for w in self.workers:
                    if w.frozen_until and w.frozen_until <= now:
                        w.thaw()
                self._approve_everything()
                unfinished = self.conn.execute(
                    "SELECT count(*) AS n FROM runs WHERE finished_at IS NULL").fetchone()["n"]
                if self.report.kills.total() < self.goal:
                    for _ in range(2 * self.n_workers - unfinished):
                        self._create_run()
                    if now >= next_strike:
                        self._strike()
                        next_strike = now + self.rnd.uniform(0, 0.4)
                elif unfinished == 0 and not any(w.frozen_until for w in self.workers):
                    time.sleep(LEASE_S)  # let thawed workers try their late writes
                    self._replace_dead(logs)
                    return
                if now > deadline:
                    self.report.violations.append(f"timeout: {unfinished} runs did not finish")
                    return
                time.sleep(0.03)
        finally:
            for w in self.workers:
                w.popen.kill()
                w.popen.wait()
                self._read_log(w)

    def _create_run(self) -> None:
        n = self.report.runs
        steps = [{"kind": "tool", "name": "work", "input": {"run": n, "step": i}, "cost": 0.1}
                 for i in range(self.rnd.randint(2, 6))]
        if self.rnd.random() < 0.3:
            steps[-1] |= {"name": "decide", "input": steps[-1]["input"] | {"rounds": self.rnd.randint(1, 3)}}
        if self.rnd.random() < 0.25:
            self.rnd.choice(steps)["approval"] = {"risk": "low", "summary": "crash test", "timeout_s": 3600}
        store.create_run(self.conn, f"crash-{n}", steps)
        self.report.runs += 1
        self.created[f"crash-{n}"] = [s["input"]["step"] for s in steps]

    def _approve_everything(self) -> None:
        for s in self.conn.execute("SELECT id FROM steps WHERE status = 'waiting_approval'").fetchall():
            store.resolve_approval(self.conn, s["id"], "approve", "crash test")

    def _strike(self) -> None:
        """Hit a worker that holds a run right now; killing idle ones would prove nothing."""
        rows = self.conn.execute("SELECT worker_id FROM runs WHERE status = 'running' ORDER BY created_at")
        busy = {r["worker_id"] for r in rows}
        victims = [w for w in self.workers
                   if w.id in busy and not w.frozen_until and not w.stopped and w.popen.poll() is None]
        if not victims:
            return
        victim = self.rnd.choice(victims)
        strike = STRIKES[self.strikes % len(STRIKES)]
        self.strikes += 1
        if strike == "kill":
            victim.kill()
        elif strike == "stop":
            victim.stopped = True
            victim.popen.terminate()
        elif strike == "cut":
            victim.undisturbed = False
            # Both connections, main and heartbeat, possibly in the middle of a commit.
            self.report.cuts += self.conn.execute(
                """SELECT count(pg_terminate_backend(pid)) AS n FROM pg_stat_activity
                   WHERE datname = current_database() AND application_name = %s""", (victim.id,)
            ).fetchone()["n"]
        elif victim.freeze(self.rnd.uniform(1.2, 2) * LEASE_S):
            self.report.freezes += 1

    def _replace_dead(self, logs: Path) -> None:
        for i, w in enumerate(self.workers):
            if w.popen.poll() is None:
                continue
            log = self._read_log(w)
            if "SELF-KILL" in log:
                self.report.kills[log.split("SELF-KILL ")[1].split()[0]] += 1
            elif w.killed:
                self.report.kills["any_moment"] += 1
            elif w.stopped and w.popen.returncode == 0:
                self.report.stops += 1
                if w.undisturbed:
                    self.stopped.add(w.id)
            else:
                self.report.violations.append(f"worker crashed by itself: {log[-2000:]}")
            self.workers[i] = Process(self.env, logs)

    def _read_log(self, w: Process) -> str:
        log = w.log.read_text(errors="replace")
        self.report.lost_leases += log.count("lost the lease")
        if log.startswith("PID ") and int(log.split()[1]) != w.popen.pid:
            self.report.violations.append("the test controls a launcher, not the worker itself")
        return log


def check(engine: psycopg.Connection, target: psycopg.Connection, created: dict[str, list], report: Report,
          stopped: set[str] = frozenset()) -> None:
    """Every promise of the engine, checked from the outside with plain queries."""
    bad = report.violations.append
    steps_of, events_of = {}, {}
    for s in engine.execute("SELECT * FROM steps ORDER BY run_id, index"):
        steps_of.setdefault(s["run_id"], []).append(s)
    for e in engine.execute("SELECT * FROM events ORDER BY run_id, seq"):
        events_of.setdefault(e["run_id"], []).append(e)
    runs = engine.execute("SELECT * FROM runs").fetchall()
    if len(runs) != report.runs:
        bad(f"{report.runs} runs created, {len(runs)} found")

    for run in runs:
        steps, events = steps_of[run["id"]], events_of[run["id"]]
        name = run["name"]
        if run["status"] != "succeeded":
            bad(f"{name}: ended as {run['status']}, {run['error']}")
        if [e["seq"] for e in events] != list(range(1, run["last_seq"] + 1)):
            bad(f"{name}: seq has gaps or repeats")
        if [e["type"] for e in events].count("run_finished") != 1 or events[-1]["type"] != "run_finished":
            bad(f"{name}: run_finished is not the one last event")
        for worker in {e["data"]["worker_id"] for e in events if e["type"] == "worker_lost"} & stopped:
            bad(f"{name}: {worker} was asked to stop, but did not hand its run over")
        done = [e["step_id"] for e in events if e["type"] == "step_succeeded"]
        if done != [s["id"] for s in steps]:
            bad(f"{name}: steps were not each recorded as succeeded once, in order")
        for s in steps:
            starts = sum(e["type"] == "step_started" and e["step_id"] == s["id"] for e in events)
            if s["status"] != "succeeded" or s["attempt"] != starts:
                bad(f"{name}: step {s['index']} is {s['status']}, attempt {s['attempt']}, {starts} starts")
        # Each recorded decision and the steps it added belong together: none missing, none from another attempt.
        decisions = [s for s in steps if s["name"] == "decide"]
        added = [step for s in decisions for step in s["output"]["added"]] if run["status"] == "succeeded" else []
        if [s["input"]["step"] for s in steps] != created[name] + added:
            bad(f"{name}: the steps are not the ones that were decided")
        announced = [s["id"] for e in events if e["type"] == "steps_added" for s in e["data"]["steps"]]
        if announced != [str(s["id"]) for s in steps[len(created[name]):]]:
            bad(f"{name}: steps_added does not match the steps")
        report.steps += len(steps)
        report.added_steps += len(steps) - len(created[name])
        report.repeated_decisions += sum(s["attempt"] - s["failures"] - 1 for s in decisions)
        if run["cost_used"] != sum(s["cost"] * s["attempt"] for s in steps):
            bad(f"{name}: cost_used is {run['cost_used']}")

    keys = {s["idempotency_key"] for steps in steps_of.values() for s in steps}
    effects = dict(target.execute("SELECT key, count(*) FROM effects GROUP BY key").fetchall())
    for key in sorted(keys | effects.keys()):
        if effects.get(key, 0) != 1 or key not in keys:
            bad(f"effect {key} happened {effects.get(key, 0)} times")
    report.repeated_requests = target.execute(
        "SELECT count(*) - count(DISTINCT key) FROM requests").fetchone()[0]


def run(*, kills: int, seed: int, workers: int = 8, target_honours_keys: bool = True,
        keep_on_failure: bool = True) -> Report:
    name = f"yedican_crash_{uuid.uuid4().hex[:8]}"
    names = [name, f"{name}_target"]
    engine_url, target_url = (make_conninfo(SERVER, dbname=n) for n in names)
    started = time.monotonic()
    with psycopg.connect(SERVER, autocommit=True) as admin:
        for n in names:
            admin.execute(f"CREATE DATABASE {n}")
        try:
            with store.connect(engine_url) as engine, psycopg.connect(target_url, autocommit=True) as target:
                store.create_schema(engine)
                target.execute(TARGET_SCHEMA)
                test = CrashTest(engine_url, target_url, kills=kills, seed=seed, workers=workers,
                                 target_honours_keys=target_honours_keys)
                # Windows can keep the log of a killed process open for a moment, so cleaning up may fail.
                with test.conn, tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as logs:
                    test.execute(Path(logs))
                check(engine, target, test.created, test.report, test.stopped)
        except BaseException:
            keep_on_failure = False
            raise
        finally:
            if keep_on_failure and test.report.violations:
                print(f"databases kept for inspection: {', '.join(names)}", file=sys.stderr)
            else:
                for n in names:
                    admin.execute(f"DROP DATABASE {n} WITH (FORCE)")
    test.report.seconds = time.monotonic() - started
    return test.report


def proved_nothing(report: Report) -> str | None:
    """A clean result only counts if the dangerous moments really happened."""
    if not report.kills["after_effect"] or not report.repeated_requests:
        return "no worker died between the effect and its record"
    if not report.freezes or not report.lost_leases:
        return "no frozen worker came back after losing its lease"
    if not report.kills["before_record"] or not report.kills["while_adding"]:
        return "no worker died while recording a decision"
    if not report.cuts:
        return "no database connection was cut"
    if "stop" in STRIKES and not report.stops:
        return "no worker was asked to stop"
    return None


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--kills", type=int, default=1000)
    p.add_argument("--seed", type=int, default=random.randrange(2**32))
    p.add_argument("--workers", type=int, default=8)
    a = p.parse_args()
    print(f"seed {a.seed}", flush=True)
    report = run(kills=a.kills, seed=a.seed, workers=a.workers)
    print(report)
    problem = "violations found" if report.violations else proved_nothing(report)
    sys.exit(problem)


if __name__ == "__main__":
    main()
