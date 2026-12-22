"""Runs steps. Can be killed at any instruction without corrupting a run."""

import argparse
import importlib
import os
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from . import store


@dataclass(frozen=True)
class StepContext:
    input: Any
    idempotency_key: str  # pass this to every outside system you change
    attempt: int
    lease_lost: threading.Event  # long handlers should check it and stop early


Handler = Callable[[StepContext], Any]


class Worker:
    def __init__(self, dsn: str, handlers: dict[str, Handler], *, worker_id: str | None = None,
                 lease_s: float = 15, max_failures: int = 3, retry_delay_s: float = 0.5):
        self.dsn, self.handlers = dsn, handlers
        self.worker_id = worker_id or f"worker-{uuid.uuid4().hex[:8]}"
        self.lease_s, self.max_failures, self.retry_delay_s = lease_s, max_failures, retry_delay_s
        self.conn = store.connect(dsn)

    def run_forever(self, idle_s: float = 0.2) -> None:
        while True:
            if not self.run_once():
                store.expire_approvals(self.conn)
                time.sleep(idle_s)

    def run_once(self) -> bool:
        """Claim one run and take it as far as possible. False if there was nothing to do."""
        claim = store.claim_run(self.conn, self.worker_id, self.lease_s)
        if claim is None:
            return False
        lost, stop = threading.Event(), threading.Event()
        beat = threading.Thread(target=self._heartbeat, args=(claim, lost, stop), daemon=True)
        beat.start()
        try:
            while step := store.begin_next_step(self.conn, claim):
                self._execute(claim, step, lost)
        except store.LeaseLost:
            pass  # someone else continues from the last recorded step
        finally:
            stop.set()
            beat.join()
        return True

    def _execute(self, claim: store.Claim, step: store.Row, lost: threading.Event) -> None:
        ctx = StepContext(step["input"], step["idempotency_key"], step["attempt"], lost)
        try:
            handler = self.handlers.get(step["name"])
            if handler is None:
                raise LookupError(f"no handler named {step['name']!r}")
            output = handler(ctx)
        except Exception as e:  # noqa: BLE001 - any handler error becomes a recorded failure
            error = {"code": type(e).__name__, "message": str(e)[:500]}
            if store.fail_step(self.conn, claim, step, error, self.max_failures):
                time.sleep(self.retry_delay_s * 2 ** step["failures"])
            return
        store.complete_step(self.conn, claim, step, output)

    def _heartbeat(self, claim: store.Claim, lost: threading.Event, stop: threading.Event) -> None:
        try:
            with store.connect(self.dsn) as conn:
                while not stop.wait(self.lease_s / 3):
                    store.renew_lease(conn, claim, self.lease_s)
        except Exception:  # noqa: BLE001 - lost lease or lost database: either way, stop claiming ownership
            lost.set()


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("handlers", help="module:dict, for example tests.chaos:HANDLERS")
    p.add_argument("--id")
    p.add_argument("--lease", type=float, default=15)
    a = p.parse_args()
    module, name = a.handlers.split(":")
    handlers = getattr(importlib.import_module(module), name)
    Worker(os.environ["DATABASE_URL"], handlers, worker_id=a.id, lease_s=a.lease).run_forever()


if __name__ == "__main__":
    main()
