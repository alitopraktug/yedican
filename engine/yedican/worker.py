"""Runs steps. Can be killed at any instruction without corrupting a run."""

import argparse
import importlib
import logging
import os
import signal
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import psycopg

from . import metrics, store

log = logging.getLogger("yedican.worker")


class Lease:
    """The worker's own view of its lease. It may give up early, but never holds on too long.

    Time runs from before the database was asked, so our deadline is never later than the database's.
    Once lost it stays lost, even if a slow renewal succeeds later: a handler may have stopped early by then.
    """

    def __init__(self, seconds: float, asked_at: float):
        self._seconds = seconds
        self._deadline = asked_at + seconds
        self._lost = False

    @property
    def lost(self) -> bool:
        if time.monotonic() >= self._deadline:
            self._lost = True
        return self._lost

    def extend(self, asked_at: float) -> None:
        self._deadline = asked_at + self._seconds

    def give_up(self) -> None:
        self._lost = True


@dataclass(frozen=True)
class StepContext:
    input: Any
    idempotency_key: str  # pass this to every outside system you change
    attempt: int
    lease: Lease  # long handlers should check `lease.lost` and stop early
    cost: float = 0
    history: Callable[[], list[store.Row]] = list  # the steps before this one, with their outputs


@dataclass(frozen=True)
class Continue:
    """Returned by a handler that wants more steps: they go to the end of the run, recorded with the output."""

    output: Any
    next_steps: list[dict] = field(default_factory=list)  # as in POST /runs


Handler = Callable[[StepContext], Any]  # returns the output, or Continue


def _describe(e: Exception) -> dict:
    # PostgreSQL cannot store NUL characters or lone surrogates.
    message = str(e).encode("utf-8", "replace").decode("utf-8").replace("\x00", "?")
    return {"code": type(e).__name__, "message": message[:500]}


class Worker:
    def __init__(self, dsn: str, handlers: dict[str, Handler], *, worker_id: str | None = None,
                 lease_s: float = 15, max_failures: int = 3, max_crashes: int = 5,
                 retry_delay_s: float = 0.5, reconnect_delay_s: float = 1, step_timeout_s: float = 600,
                 on_stuck: Callable[[], None] = lambda: None):
        self.dsn, self.handlers = dsn, handlers
        self.worker_id = worker_id or f"worker-{uuid.uuid4().hex[:8]}"
        self.lease_s, self.max_failures, self.max_crashes = lease_s, max_failures, max_crashes
        self.retry_delay_s, self.reconnect_delay_s = retry_delay_s, reconnect_delay_s
        self.step_timeout_s, self.on_stuck = step_timeout_s, on_stuck
        self._handler_started: float | None = None
        self.conn: psycopg.Connection[store.Row] | None = None
        self._stopping = False  # no threading.Event: setting one in a signal handler can block forever

    def stop(self) -> None:
        """Finish the current step, hand the run over and leave `run_forever`."""
        self._stopping = True

    def run_forever(self, idle_s: float = 0.2) -> None:
        while not self._stopping:
            try:
                if not self.run_once():
                    store.expire_approvals(self.conn)
                    time.sleep(idle_s)
            except (psycopg.OperationalError, psycopg.errors.UndefinedTable) as e:
                # The run we held, if any, is picked up again when its lease runs out. No tables: the API, which creates
                # them, has not started yet.
                log.warning("%s: cannot use the database, trying again: %s", self.worker_id, e)
                self._disconnect()
                time.sleep(self.reconnect_delay_s)
        self._disconnect()

    def _disconnect(self) -> None:
        if self.conn is not None:
            self.conn.close()
            self.conn = None

    def run_once(self) -> bool:
        """Claim one run and take it as far as possible. False if there was nothing to do."""
        if self.conn is None:
            self.conn = store.connect(self.dsn)
        asked_at = time.monotonic()
        claim = store.claim_run(self.conn, self.worker_id, self.lease_s)
        if claim is None:
            return False
        metrics.CLAIMS.labels(claim.reason).inc()
        lease, done = Lease(self.lease_s, asked_at), threading.Event()
        beat = threading.Thread(target=self._heartbeat, args=(claim, lease, done), daemon=True)
        beat.start()
        try:
            while step := store.begin_next_step(self.conn, claim, self.max_crashes):
                if not self._execute(claim, step, lease):
                    break
                if self._stopping:
                    store.hand_over(self.conn, claim)
                    break
        except store.LeaseLost:
            # Someone else continues from the last recorded step.
            metrics.LEASES_LOST.inc()
            log.info("%s: lost the lease of run %s", self.worker_id, claim.run_id)
        finally:
            done.set()
            beat.join(timeout=1)  # it may hang on a dead connection, and it can do no harm any more
        return True

    def _execute(self, claim: store.Claim, step: store.Row, lease: Lease) -> bool:
        """Run one step and record the result. False if the run has failed for good."""
        ctx = StepContext(step["input"], step["idempotency_key"], step["attempt"], lease, float(step["cost"]),
                          lambda: store.finished_steps(self.conn, step))
        output, error, started = None, None, time.monotonic()
        try:
            handler = self.handlers.get(step["name"])
            if handler is None:
                raise LookupError(f"no handler named {step['name']!r}")
            self._handler_started = time.monotonic()
            output = handler(ctx)
        except Exception as e:  # noqa: BLE001 - any handler error becomes a recorded failure
            error = e
        finally:
            self._handler_started = None
        if lease.lost:
            raise store.LeaseLost(claim.run_id)  # the handler may have stopped early: do not trust its output
        if error is None:
            result = output if isinstance(output, Continue) else Continue(output)
            try:
                store.complete_step(self.conn, claim, step, result.output, result.next_steps)
                self._measure(step, "succeeded", started)
                return True
            except store.OutputRejected as e:
                error = e
        goes_on = store.fail_step(self.conn, claim, step, _describe(error), self.max_failures)
        self._measure(step, "failed", started)
        if not goes_on:
            return False
        time.sleep(self.retry_delay_s * 2 ** step["failures"])
        return True

    def _measure(self, step: store.Row, outcome: str, started: float) -> None:
        # Names come from whoever creates runs. Only known ones, or Prometheus would keep a series for each typo.
        name = step["name"] if step["name"] in self.handlers else "unknown"
        metrics.STEP_SECONDS.labels(name, outcome).observe(time.monotonic() - started)

    def _heartbeat(self, claim: store.Claim, lease: Lease, done: threading.Event) -> None:
        conn, pause = None, self.lease_s / 3
        while not done.wait(pause) and not lease.lost:
            started = self._handler_started
            if started is not None and time.monotonic() - started > self.step_timeout_s:
                # A thread cannot be stopped from outside, but we can let the run go. It counts as a crash.
                log.error("%s: a step of run %s is stuck, giving it up", self.worker_id, claim.run_id)
                lease.give_up()
                self.on_stuck()
                break
            try:
                conn = conn or store.connect(self.dsn)
                asked_at = time.monotonic()
                store.renew_lease(conn, claim, self.lease_s)
                lease.extend(asked_at)
                store.expire_approvals(conn)  # here too: every worker may be busy for hours
                pause = self.lease_s / 3
            except store.LeaseLost:
                lease.give_up()
            except psycopg.Error as e:
                log.warning("%s: heartbeat failed, trying again: %s", self.worker_id, e)
                if conn is not None:
                    conn.close()
                conn, pause = None, self.lease_s / 10
        if conn is not None:
            conn.close()


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("handlers", help="module:dict, for example my_agent:HANDLERS")
    p.add_argument("--id")
    p.add_argument("--lease", type=float, default=15)
    p.add_argument("--max-crashes", type=int, default=5)
    p.add_argument("--step-timeout", type=float, default=600)
    p.add_argument("--metrics", metavar="HOST:PORT", help="serve metrics for Prometheus here")
    a = p.parse_args()
    logging.basicConfig(level=logging.INFO)
    module, name = a.handlers.split(":")
    handlers = getattr(importlib.import_module(module), name)
    worker = Worker(os.environ["DATABASE_URL"], handlers, worker_id=a.id, lease_s=a.lease,
                    max_crashes=a.max_crashes, step_timeout_s=a.step_timeout,
                    on_stuck=lambda: os._exit(70))  # whoever started the worker starts a new one

    def stop(number, _frame):
        log.info("%s: stopping after the current step", worker.worker_id)
        signal.signal(number, signal.SIG_DFL)  # the second time, end at once
        worker.stop()

    if a.metrics:
        metrics.serve(a.metrics)
    log.info("%s: ready", worker.worker_id)
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    worker.run_forever()


if __name__ == "__main__":
    # Python runs this file as "__main__" and would load it again as "yedican.worker" for the handlers. Their Continue
    # would then be a different class from ours, so use that second copy from the start.
    from yedican import worker

    worker.main()
