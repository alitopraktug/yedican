"""Step handlers for the crash test, and the outside system they change.

The target is a separate database with its own connection and transactions. It logs every request, so the test
can tell "asked twice, applied once" from "asked once".
"""

import os
import random
import signal
import time

import psycopg

TARGET_SCHEMA = """
CREATE TABLE requests (key text NOT NULL);           -- every call, repeated ones too
CREATE TABLE seen     (key text PRIMARY KEY);        -- how the target honours idempotency keys
CREATE TABLE effects  (key text NOT NULL);           -- what really happened; nothing prevents duplicates here
"""

DIE_BEFORE, FAIL, DIE_AFTER = 0.03, 0.05, 0.10  # chances per attempt
_target: psycopg.Connection | None = None


def apply_effect(key: str) -> None:
    global _target
    if _target is None:
        _target = psycopg.connect(os.environ["TARGET_URL"], autocommit=True)
    with _target.transaction():
        _target.execute("INSERT INTO requests VALUES (%s)", (key,))
        new = _target.execute("INSERT INTO seen VALUES (%s) ON CONFLICT DO NOTHING", (key,)).rowcount
        if new or os.environ.get("TARGET_IGNORES_KEYS"):
            _target.execute("INSERT INTO effects VALUES (%s)", (key,))


def die(where: str) -> None:
    """Die like `kill -9`: no exception, no cleanup, no flush."""
    os.write(2, f"SELF-KILL {where}\n".encode())
    # On Windows, os.kill with SIGTERM is TerminateProcess.
    os.kill(os.getpid(), getattr(signal, "SIGKILL", signal.SIGTERM))
    time.sleep(60)  # never reached


def work(ctx):
    # Decided by seed, step and attempt alone, so the same seed makes the same choices on any worker.
    rnd = random.Random(f"{os.environ['CRASH_SEED']}:{ctx.input['run']}:{ctx.input['step']}:{ctx.attempt}")
    time.sleep(rnd.uniform(0, 0.05))
    if rnd.random() < DIE_BEFORE:
        die("before_effect")
    if ctx.attempt == 1 and rnd.random() < FAIL:
        raise RuntimeError("planned failure")
    apply_effect(ctx.idempotency_key)
    if rnd.random() < DIE_AFTER:
        die("after_effect")  # the effect is committed, the step is not recorded yet
    time.sleep(rnd.uniform(0, 0.02))
    return {"attempt": ctx.attempt}


HANDLERS = {"work": work}

# The test compares this with the process it kills, to be sure that it hits the worker and not a launcher.
if "TARGET_URL" in os.environ:
    os.write(2, f"PID {os.getpid()}\n".encode())
