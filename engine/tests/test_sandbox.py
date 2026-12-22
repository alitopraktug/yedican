"""Escape and abuse attempts. Each one runs as untrusted code inside the sandbox."""

import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

from yedican import sandbox, store
from yedican.sandbox import Limits, run_code
from yedican.worker import Worker

from .helpers import run_row, step_rows

ENGINE = Path(__file__).resolve().parent.parent


def problem() -> str | None:
    try:
        found = subprocess.run(["docker", "image", "inspect", sandbox.IMAGE], capture_output=True, text=True,
                               timeout=30)
    except (OSError, subprocess.TimeoutExpired) as e:
        return f"Docker is not available: {e}"
    return None if found.returncode == 0 else f"image missing, run: docker pull {sandbox.IMAGE}"


PROBLEM = problem()
if PROBLEM and os.environ.get("REQUIRE_SANDBOX"):
    raise RuntimeError(PROBLEM)  # in CI a skipped security test would look like a passed one
pytestmark = pytest.mark.skipif(PROBLEM is not None, reason=str(PROBLEM))

# Returns "ok: ..." if the action worked and the error otherwise.
ATTEMPT = """
def attempt(action):
    try:
        return f"ok: {action()}"
    except BaseException as e:
        return f"{type(e).__name__}: {e}"
"""


def attempt(expression: str, setup: str = "", **options) -> str:
    code = f"{ATTEMPT}\n{setup}\ndef main(value):\n    return attempt(lambda: {expression})"
    return run_code(code, **options)


def containers() -> list[str]:
    out = subprocess.run(["docker", "ps", "--quiet", "--filter", f"label={sandbox.LABEL}"],
                         capture_output=True, text=True, check=True)
    return out.stdout.split()


def test_code_gets_its_input_and_returns_json():
    assert run_code("def main(v):\n    print('noise')\n    return {'sum': sum(v)}", [1, 2, 3]) == {"sum": 6}


# --- network ---

def test_there_is_only_a_loopback_interface():
    assert run_code("import socket\ndef main(v): return [n for _, n in socket.if_nameindex()]") == ["lo"]


@pytest.mark.parametrize("address", [("1.1.1.1", 443), ("172.17.0.1", 5439), ("169.254.169.254", 80)],
                         ids=["internet", "host database", "cloud metadata"])
def test_nothing_can_be_reached(address):
    assert "unreachable" in attempt(f"socket.create_connection({address!r}, 2)", "import socket")


def test_names_cannot_be_resolved():
    assert attempt("socket.gethostbyname('example.com')", "import socket").startswith("gaierror")


# --- file system ---

@pytest.mark.parametrize("path", [
    "/x", "/etc/passwd", "/usr/local/x", "/dev/x", "/dev/shm/x", "/proc/sys/kernel/hostname"])
def test_nothing_outside_tmp_can_be_written(path):
    assert not attempt(f"open({path!r}, 'a').write('x')").startswith("ok")


def test_the_root_file_system_is_read_only():
    # Not only "permission denied": this must hold even for a process that became root.
    mounts = run_code("def main(v): return [l.split() for l in open('/proc/mounts')]")
    assert [m[3].split(",")[0] for m in mounts if m[1] == "/"] == ["ro"]


def test_tmp_is_writable_small_and_not_executable():
    assert attempt("open('/tmp/x', 'w').write('hello')") == "ok: 5"
    assert "No space left" in attempt("open('/tmp/x', 'wb').write(bytes(20_000_000))")
    script = ("import os, subprocess\nopen('/tmp/x', 'w').write('#!/bin/sh\\necho hi')\n"
              "os.chmod('/tmp/x', 0o700)")
    assert attempt("subprocess.check_output(['/tmp/x'])", script).startswith("PermissionError")


def test_no_host_files_are_mounted():
    mounts = run_code("def main(v): return [l.split()[1:3] for l in open('/proc/mounts')]")
    # Docker itself always provides these three small files.
    given = {"/etc/resolv.conf", "/etc/hostname", "/etc/hosts"}
    real = [m for m, kind in mounts if not m.startswith(("/proc", "/sys", "/dev"))]
    assert set(real) - given == {"/", "/tmp"}
    assert attempt("os.stat('/var/run/docker.sock')", "import os").startswith("FileNotFoundError")


def test_runs_do_not_see_each_other():
    attempt("open('/tmp/secret', 'w').write('x')")
    assert attempt("open('/tmp/secret').read()").startswith("FileNotFoundError")


# --- privileges ---

def test_the_process_has_no_privileges():
    status = run_code("def main(v): return dict(l.strip().split(':\\t', 1) for l in open('/proc/self/status')"
                      " if ':\\t' in l)")
    assert status["Uid"].split() == ["65534"] * 4
    assert [int(status[c], 16) for c in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")] == [0] * 5
    assert (status["NoNewPrivs"], status["Seccomp"]) == ("1", "2")


@pytest.mark.parametrize("call", [
    "os.setuid(0)", "os.unshare(os.CLONE_NEWUSER)", "os.unshare(os.CLONE_NEWNET)", "os.chroot('/tmp')",
    "os.sethostname('x') if hasattr(os, 'sethostname') else socket.sethostname('x')",
    "os.mknod('/tmp/disk', 0o60600, os.makedev(8, 0))",
])
def test_privileged_calls_are_refused(call):
    assert attempt(call, "import os, socket").startswith(("PermissionError", "OSError"))


def test_no_host_devices_or_processes_are_visible():
    names = run_code("import os\ndef main(v): return [os.listdir('/dev'), "
                     "[int(p) for p in os.listdir('/proc') if p.isdigit()]]")
    assert not [d for d in names[0] if d.startswith(("sd", "vd", "nvme", "loop", "mem", "kvm"))]
    assert len(names[1]) <= 3


# --- resource exhaustion ---

def test_an_endless_loop_is_stopped_and_leaves_nothing_behind():
    started = time.monotonic()
    with pytest.raises(sandbox.TimeLimit):
        run_code("def main(v):\n    while True: pass", limits=Limits(seconds=1))
    assert time.monotonic() - started < 8
    assert containers() == []


def test_memory_is_limited():
    with pytest.raises(sandbox.MemoryLimit):
        run_code("def main(v): return len(bytearray(400_000_000))", limits=Limits(memory_mb=64))


def test_open_files_and_core_dumps_are_limited():
    limits = run_code("import resource as r\ndef main(v): return [r.getrlimit(r.RLIMIT_NOFILE), "
                      "r.getrlimit(r.RLIMIT_CORE)]")
    assert limits == [[256, 256], [0, 0]]


def test_output_is_not_logged_on_the_host():
    drivers = []

    def look() -> bool:
        if ids := containers():
            out = subprocess.run(["docker", "inspect", "--format", "{{.HostConfig.LogConfig.Type}}", ids[0]],
                                 capture_output=True, text=True)
            drivers.append(out.stdout.strip())
        return bool(drivers)

    with pytest.raises(sandbox.Stopped):
        run_code("import time\ndef main(v): time.sleep(60)", stopped=look)
    assert drivers == ["none"]


def test_a_fork_bomb_hits_the_process_limit():
    code = """
import os, time
def main(v):
    n = 0
    try:
        while n < 500:
            if os.fork() == 0:
                time.sleep(30)
                os._exit(0)
            n += 1
    except OSError:
        pass
    return n
"""
    assert 5 < run_code(code, limits=Limits(processes=32)) < 32
    assert containers() == []  # the sleeping children died with the container


def test_cpu_is_limited():
    code = """
import os, time
def main(v):
    end = time.monotonic() + 2
    for _ in range(3):
        if os.fork() == 0:
            while time.monotonic() < end: pass
            os._exit(0)
    for _ in range(3): os.wait()
    return os.times().children_user + os.times().children_system
"""
    assert run_code(code, limits=Limits(cpus=0.5)) < 1.6  # three busy processes would use up to 6 seconds


def test_too_much_output_is_cut_off():
    with pytest.raises(sandbox.OutputLimit):
        run_code("def main(v): return 'x' * 5_000_000")
    flood = "import os\ndef main(v):\n    while True: os.write(2, b'x' * 65536)"
    with pytest.raises(sandbox.TimeLimit):
        run_code(flood, limits=Limits(seconds=1))


def test_the_container_ends_even_if_our_process_is_killed():
    code = "def main(v):\n    while True: pass"
    child = subprocess.Popen(
        [sys.executable, "-c",
         f"from yedican.sandbox import *; run_code({code!r}, limits=Limits(seconds=1))"],
        cwd=ENGINE)
    deadline = time.monotonic() + 20
    while not containers():
        assert time.monotonic() < deadline
        time.sleep(0.05)
    child.kill()
    child.wait()
    while containers():
        assert time.monotonic() < deadline, "the container outlived its worker"
        time.sleep(0.2)


# --- secrets and results ---

def test_the_environment_of_the_worker_is_not_passed_on(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", "secret")
    seen = run_code("import os\ndef main(v): return [dict(os.environ), open('/proc/1/environ').read()]")
    assert "secret" not in str(seen)
    assert "DATABASE_URL" not in str(seen)


@pytest.mark.parametrize("code", [
    "def main(v): return float('nan')",
    "def main(v): return {1, 2}",
    "def main(v): raise ValueError('no')",
    "def main(v): raise SystemExit(3)",
    "import os\ndef main(v): os._exit(0)",
    "import os\nfor fd in range(3, 20):\n    try: os.write(fd, b'[' * 200_000)\n    except OSError: pass\n"
    "os._exit(0)",
    "this is not python",
], ids=["nan", "not json", "error", "exit", "no answer", "forged nesting", "syntax"])
def test_bad_results_are_plain_failures(code):
    with pytest.raises(sandbox.CodeFailed):
        run_code(code)


def test_a_result_nobody_needs_is_stopped():
    with pytest.raises(sandbox.Stopped):
        run_code("import time\ndef main(v): time.sleep(60)", stopped=lambda: True)
    assert containers() == []


def test_a_code_step_runs_through_the_engine(conn, dsn):
    code = "def main(v):\n    if v > 1: raise ValueError('too big')\n    return v + 1"
    steps = [{"kind": "code", "name": "python", "input": {"code": code, "input": n}} for n in (1, 2)]
    run_id = store.create_run(conn, "sandboxed", steps)
    Worker(dsn, sandbox.HANDLERS, max_failures=1).run_once()
    assert step_rows(conn, run_id)[0]["output"] == 2
    error = run_row(conn, run_id)["error"]
    assert error["code"] == "CodeFailed" and "too big" in error["message"]
