"""Runs untrusted Python in a throwaway Docker container.

The code gets no network, no host files, no environment, no privileges, and a bounded amount of memory, CPU,
processes, disk, output and time. It still shares the host's kernel: see docs/adr/0005-sandbox.md.
"""

import json
import os
import subprocess
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from .worker import StepContext

IMAGE = os.environ.get(
    "YEDICAN_SANDBOX_IMAGE",
    # Pinned: the same tag can point to a different image tomorrow.
    "python:3.14-slim@sha256:f184ac0582d6fbb935f7398493e0e2dc0a378afb0ee0ce9fe9cf42529e419f76")
LABEL = "yedican.sandbox"

# The answer goes to the original stdout; anything the code prints goes to stderr instead.
RUNNER = """
import json, os, sys
job = json.load(sys.stdin)
answer = os.dup(1)
os.dup2(2, 1)
scope = {"__name__": "step"}
exec(compile(job["code"], "step.py", "exec"), scope)
text = json.dumps(scope["main"](job["input"]), allow_nan=False)
with os.fdopen(answer, "w") as f:
    f.write(text)
"""


class SandboxError(Exception):
    pass


class CodeFailed(SandboxError):
    """The code raised an error, exited or returned something that is not JSON."""


class TimeLimit(SandboxError):
    pass


class MemoryLimit(SandboxError):
    pass


class OutputLimit(SandboxError):
    pass


class Stopped(SandboxError):
    """The caller did not want the result any more."""


class SandboxUnavailable(SandboxError):
    """Docker itself could not run the container."""


@dataclass(frozen=True)
class Limits:
    seconds: float = 10
    memory_mb: int = 256
    cpus: float = 1
    processes: int = 64
    tmp_mb: int = 16
    output_bytes: int = 1_000_000


def problem() -> str | None:
    """Why code cannot run here, or None."""
    try:
        found = subprocess.run(["docker", "image", "inspect", IMAGE], capture_output=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired) as e:
        return f"Docker is not available: {e}"
    return None if found.returncode == 0 else f"image missing, run: docker pull {IMAGE}"


def _command(name: str, limits: Limits) -> list[str]:
    memory = f"{limits.memory_mb}m"
    return [
        "docker", "run", "--rm", "--interactive", "--pull", "never", "--name", name, "--label", LABEL,
        "--network", "none",
        "--read-only", "--tmpfs", f"/tmp:rw,noexec,nosuid,nodev,size={limits.tmp_mb}m", "--workdir", "/tmp",
        "--user", "65534:65534", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--memory", memory, "--memory-swap", memory,  # equal values: no swap
        "--cpus", str(limits.cpus), "--pids-limit", str(limits.processes),
        "--ulimit", "core=0", "--ulimit", "nofile=256", "--ipc", "none",
        "--log-driver", "none",  # otherwise Docker writes all output to the host's disk
        IMAGE,
        # A second clock inside the container: if our process is killed, the container still ends.
        "timeout", "--signal=KILL", str(limits.seconds + 5), "python", "-I", "-c", RUNNER,
    ]


class _Reader(threading.Thread):
    """Reads a pipe to its end, but keeps only the first or last `limit` bytes."""

    def __init__(self, pipe, limit: int, keep_last: bool = False):
        super().__init__(daemon=True)
        self.pipe, self.limit, self.keep_last = pipe, limit, keep_last
        self.data, self.overflow = b"", False
        self.start()

    def run(self) -> None:
        while chunk := self.pipe.read1(65536):
            self.data += chunk
            if len(self.data) > self.limit:
                self.overflow = True
                self.data = self.data[-self.limit:] if self.keep_last else self.data[:self.limit]


def _send(pipe, data: bytes) -> None:
    try:
        with pipe:
            pipe.write(data)
    except OSError:
        pass  # the container ended before it read everything; its exit code tells why


def _destroy(name: str, process: subprocess.Popen) -> None:
    """Kill the container, not only the `docker` client. It may still be starting, so keep trying."""
    deadline = time.monotonic() + 15
    while process.poll() is None and time.monotonic() < deadline:
        subprocess.run(["docker", "kill", name], capture_output=True, timeout=15)
        try:
            process.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            pass
    process.kill()
    process.wait()


def run_code(code: str, value: Any = None, limits: Limits = Limits(),
             stopped: Callable[[], bool] = lambda: False) -> Any:
    """Call `main(value)` as defined by `code` and return its result, which must be JSON."""
    name = f"yedican-{uuid.uuid4().hex}"
    job = json.dumps({"code": code, "input": value}).encode()
    try:
        process = subprocess.Popen(_command(name, limits), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE)
    except OSError as e:
        raise SandboxUnavailable(f"cannot start docker: {e}") from e
    started = time.monotonic()
    threading.Thread(target=_send, args=(process.stdin, job), daemon=True).start()
    out, err = _Reader(process.stdout, limits.output_bytes), _Reader(process.stderr, 2000, keep_last=True)
    try:
        while process.poll() is None:
            if out.overflow:
                raise OutputLimit(f"the result is larger than {limits.output_bytes} bytes")
            if time.monotonic() - started > limits.seconds:
                raise TimeLimit(f"stopped after {limits.seconds:g} seconds")
            if stopped():
                raise Stopped("the result is not needed any more")
            time.sleep(0.02)
    finally:
        _destroy(name, process)
    out.join(5)
    err.join(5)

    # Everything below was written by untrusted code: it is data, never a reason to trust anything.
    message = err.data.decode("utf-8", "replace").strip()
    if process.returncode == 125:
        raise SandboxUnavailable(message)
    if process.returncode == 137:
        raise MemoryLimit(f"killed, most likely for using more than {limits.memory_mb} MB")
    if process.returncode != 0:
        raise CodeFailed(message[-400:] or f"exit code {process.returncode}")
    if out.overflow:
        raise OutputLimit(f"the result is larger than {limits.output_bytes} bytes")
    try:
        return json.loads(out.data)
    except (ValueError, RecursionError) as e:
        raise CodeFailed(f"the result is not JSON: {e}") from e


def python_step(ctx: StepContext) -> Any:
    """Step handler. Input: `{"code": "def main(value): ...", "input": anything}`."""
    return run_code(ctx.input["code"], ctx.input.get("input"), stopped=lambda: ctx.lease.lost)


HANDLERS = {"python": python_step}
