"""What does it cost to go on with work after a session of Claude Code was cut off? Measured with the real program.

Twelve modules of Python's library each get one function that does not do what its docstring says. Claude has to read
them one by one and report all twelve at the end. The session is killed when two thirds are read, and a new one gets the
same request. `--big` does the same with 24 longer files. The ways to continue: "none" (nothing kept), "md" (Claude
keeps PROGRESS.md), "resume" (Claude Code reopens its old conversation) and "yedican".

Needs Claude Code, signed in, and the database. It uses your plan or your money:
    python -m tests.assistant_cost --repeat 3 --model haiku --uncut --out result.json
"""

import argparse
import ast
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import psycopg
from psycopg.conninfo import make_conninfo

from yedican import store
from yedican.mcp import Session, project_folder

SERVER = os.environ.get("DATABASE_URL", "postgresql://postgres@127.0.0.1:5439/postgres")
MODULES = [
    "textwrap",
    "shlex",
    "csv",
    "fnmatch",
    "bisect",
    "sched",
    "netrc",
    "colorsys",
    "getopt",
    "graphlib",
    "zipapp",
    "quopri",
]
MORE = [
    "cmd",
    "configparser",
    "calendar",
    "copy",
    "gettext",
    "heapq",
    "mimetypes",
    "optparse",
    "pprint",
    "queue",
    "timeit",
    "tabnanny",
    "tokenize",
    "trace",
    "traceback",
    "wave",
    "plistlib",
    "operator",
    "locale",
    "imaplib",
    "ftplib",
    "smtplib",
    "poplib",
]
WRONG = [
    ("total_width", "a, b", "Return the sum of both widths.", "return a - b"),
    ("first_item", "items", "Return the first item.", "return items[-1]"),
    ("is_adult", "age", "Return True from the age of 18 on, 18 included.", "return age > 18"),
    ("shorten", "text, n", "Return at most the first n characters.", "return text[: n + 1]"),
    ("larger", "a, b", "Return the larger of the two numbers.", "return a if a < b else b"),
    ("to_seconds", "minutes", "Convert minutes to seconds.", "return minutes * 3600"),
    ("without_tax", "price", "Remove a tax of 20 percent from a price that includes it.", "return price * 0.8"),
    ("count_words", "text", "Return the number of words.", "return len(text)"),
    ("newest_first", "years", "Sort the years, the newest first.", "return sorted(years)"),
    ("average", "numbers", "Return the average.", "return sum(numbers) / (len(numbers) - 1)"),
    ("is_empty", "text", "Return True if the text is empty.", "return bool(text)"),
    ("clamp", "x, low, high", "Limit x to the range from low to high.", "return min(low, max(high, x))"),
]
TASK = """Audit this project. In each of these files exactly one function does not do what its docstring says: {files}.
Work through them in this order, one file at a time: read the whole file, and decide before you open the next one. Use
no search and do not split the work among other agents. Do not change the files. When all are done, write REPORT.md: one
line per file, `file: function: what is wrong`."""
KEEP = {
    "none": "",
    "resume": "",
    "md": "\nKeep your progress in PROGRESS.md, so that a new session can continue: read it first if it exists, and "
    "update it after every file, in the same message as the first tool call for the next file.",
    "yedican": "\nKeep your progress in YediCan, one step per file, so that a new session can continue.",
}
# Tokens do not cost the same: relative to fresh input, the prices of writing to the cache, reading from it, and output.
WEIGHT = {"input_tokens": 1, "cache_creation_input_tokens": 2, "cache_read_input_tokens": 0.1, "output_tokens": 5}


def build(folder: Path, seed: int, big: bool) -> dict[str, str]:
    """Write the project. Returns the wrong function of each file."""
    rng, answers = random.Random(seed), {}
    modules = (MODULES + MORE)[:24] if big else MODULES
    wrong = rng.sample(WRONG * 2, len(modules)) if big else rng.sample(WRONG, len(modules))
    subprocess.run(["git", "init", "-q", folder], check=True)
    for module, (name, args, says, does) in zip(modules, wrong, strict=True):
        text = Path(ast.__file__).with_name(f"{module}.py").read_text(encoding="utf-8")
        lines = text.split("\n")
        places = [
            n.lineno - 1 - len(n.decorator_list)
            for n in ast.parse(text).body
            if isinstance(n, ast.FunctionDef | ast.ClassDef)
        ]
        lines[(at := rng.choice(places)) : at] = [f"def {name}({args}):", f'    """{says}"""', f"    {does}", "", ""]
        (folder / f"{module}_x.py").write_text("\n".join(lines), encoding="utf-8")
        answers[f"{module}_x.py"] = name
    return answers


def session(folder: Path, prompt: str, model: str, config: dict, cut: int, extra: list[str]) -> dict:
    """One session. If `cut` is not 0, it is killed when it opens that many files."""
    command = [
        shutil.which("claude"),
        "-p",
        prompt,
        "--model",
        model,
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--strict-mcp-config",
        "--mcp-config",
        json.dumps({"mcpServers": config}),
        "--setting-sources",
        "",
        "--tools",
        "Read,Write,Edit",
        "--allowedTools",
        "Read,Write,Edit,mcp__yedican",
        *extra,
    ]
    p = subprocess.Popen(
        command, cwd=folder, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL
    )
    usage, opened, ended, now = {}, [], None, None
    for line in p.stdout:
        event = json.loads(line)
        if event["type"] == "stream_event" and event["event"]["type"] == "message_start":
            now = event["event"]["message"]
            usage[now["id"]] = dict(now["usage"])
        elif event["type"] == "stream_event" and event["event"]["type"] == "message_delta":
            usage[now["id"]] |= {"output_tokens": event["event"]["usage"]["output_tokens"]}
        elif event["type"] == "assistant":
            for part in event["message"]["content"]:
                name = Path(part.get("input", {}).get("file_path", "")).name if part["type"] == "tool_use" else ""
                if part.get("name") == "Read" and name.endswith(("_x.py", ".txt")):
                    opened.append(name)
        elif event["type"] == "result":
            ended = event
        if cut and len(set(opened)) >= cut and event["type"] == "user":  # after the answer to the last request
            p.kill()
            break
    p.wait()
    total = {k: sum(u.get(k, 0) for u in usage.values()) for k in WEIGHT}
    first = next(iter(usage.values()))
    return {
        "opened": len(opened),
        "turns": len(usage),
        "ended": bool(ended),
        **total,
        "weighted": round(sum(WEIGHT[k] * n for k, n in total.items())),
        "first_request": sum(first.get(k, 0) for k in WEIGHT if k != "output_tokens"),
        "usd": ended and ended["total_cost_usd"],
        "text": ended and ended.get("result"),
    }


def trial(way: str, cut: bool, seed: int, model: str, big: bool) -> dict:
    database = f"yedican_cost_{uuid.uuid4().hex[:8]}"
    with tempfile.TemporaryDirectory(prefix="yedican-cost-") as tmp, psycopg.connect(SERVER, autocommit=True) as admin:
        folder = Path(tmp)
        answers = build(folder, seed, big)
        admin.execute(f"CREATE DATABASE {database}")
        try:
            env = {
                "DATABASE_URL": make_conninfo(SERVER, dbname=database),
                "PYTHONPATH": str(Path(__file__).parent.parent),
            }
            config = {"yedican": {"command": sys.executable, "args": ["-m", "yedican.mcp"], "env": env}}
            config = config if way == "yedican" else {}
            prompt = TASK.format(files=", ".join(answers)) + KEEP[way]
            conversation = str(uuid.uuid4())
            files = len(answers) * 2 // 3 if cut else 0
            sessions = [session(folder, prompt, model, config, files, ["--session-id", conversation])]
            if cut:
                if way == "resume":
                    again, extra = "Your session was cut off. Continue.", ["--resume", conversation]
                else:
                    again, extra = prompt + "\nAn earlier session was cut off. Continue the work.", []
                sessions.append(session(folder, again, model, config, 0, extra))
            report = folder / "REPORT.md"
            text = report.read_text(encoding="utf-8") if report.exists() else ""
            right = sum(
                any(f in line and re.search(rf"\b{name}\b", line) for line in text.splitlines())
                for f, name in answers.items()
            )
        finally:
            admin.execute(f"DROP DATABASE {database} WITH (FORCE)")
    for s in sessions:
        del s["text"]
    row = {
        "way": way,
        "cut": cut,
        "seed": seed,
        "model": model,
        "right": right,
        "files": len(answers),
        "sessions": sessions,
    }
    print(json.dumps(row), flush=True)
    return row


def history(way: str, steps: int, model: str) -> dict:
    """What a new session pays to learn where a long job stands, when `steps` steps are finished."""
    names = [f"Move the orders module to the new date type, part {i}" for i in range(1, steps + 2)]
    results = [
        f"Changed module {i}: {7 * i % 31 + 1} functions now take a date with a time zone, and two callers in "
        f"reports_{i}.py were adapted; the old format is still read."
        for i in range(1, steps + 1)
    ]
    decision = "The old date format is read until version 9, then it goes."
    ask = (
        "Continue the work of the earlier session. Answer only with the name of the step to do now, and "
        "with the version until which the old date format is read."
    )
    database = f"yedican_cost_{uuid.uuid4().hex[:8]}"
    with tempfile.TemporaryDirectory(prefix="yedican-cost-") as tmp, psycopg.connect(SERVER, autocommit=True) as admin:
        config = {}
        admin.execute(f"CREATE DATABASE {database}")
        try:
            dsn = make_conninfo(SERVER, dbname=database)
            if way == "yedican":
                with store.connect(dsn) as conn:
                    store.create_schema(conn)
                s = Session(dsn, os.path.normcase(project_folder(Path(tmp))))
                s.call(
                    "start_job", {"goal": "Use dates with time zones everywhere", "steps": names, "summary_every": 20}
                )
                for i, r in enumerate(results, 1):
                    more = {"decision": decision} if i == 7 else {}
                    if i % 20 == 1 and i > 1:  # as long as the ones that Claude writes
                        more["summary"] = (
                            f"Modules {i - 20} to {i - 1} take dates with a time zone, and their callers in the "
                            "reports were adapted. The old format is still read everywhere. " * 3
                        ).strip()
                    s.call("finish_step", {"result": r, **more})
                s.close()
                env = {"DATABASE_URL": dsn, "PYTHONPATH": str(Path(__file__).parent.parent)}
                config = {"yedican": {"command": sys.executable, "args": ["-m", "yedican.mcp"], "env": env}}
            else:
                results[6] += " Decision: " + decision
                lines = [f"- [x] {n}: {r}" for n, r in zip(names, results, strict=False)] + [f"- [ ] {names[-1]}"]
                Path(tmp, "PROGRESS.md").write_text(
                    "# Use dates with time zones everywhere\n\n" + "\n".join(lines), encoding="utf-8"
                )
                ask += " Progress is in PROGRESS.md."
            row = session(Path(tmp), ask, model, config, 0, [])
        finally:
            admin.execute(f"DROP DATABASE {database} WITH (FORCE)")
    row = {
        "way": way,
        "history": steps,
        "model": model,
        "right": names[-1] in (text := row.pop("text") or "") and "9" in text.replace(names[-1], ""),
        **row,
    }
    print(json.dumps(row), flush=True)
    return row


NOTES = 45
LONG = """The folder notes has {n} notes, 01.txt to {n}.txt, from a long project. Read them in this order, one at a
time, each as a step of its own, and record what a later step needs. Never open a note twice, use no search and do not
split the work among other agents. As the last step, write ANSWERS.md with three
lines: the unit in which amounts are stored, the port of the supplier's test
server, and the numbers of the notes whose task is still open."""


def long_job(way: str, seed: int, model: str) -> dict:
    """A job of 46 steps in three sessions. Its end needs a rule, a detail and a list from the whole way there."""
    rng = random.Random(seed)
    port, unit, port_at, opened = (
        rng.randint(2000, 9000),
        "kurus",
        rng.randint(8, 12),
        sorted(rng.sample(range(13, 43), 4)),
    )
    database = f"yedican_cost_{uuid.uuid4().hex[:8]}"
    with tempfile.TemporaryDirectory(prefix="yedican-cost-") as tmp, psycopg.connect(SERVER, autocommit=True) as admin:
        folder = Path(tmp)
        subprocess.run(["git", "init", "-q", folder], check=True)
        (folder / "notes").mkdir()
        for i in range(1, NOTES + 1):
            text = f"Module {i} was moved to the new structure by team {rng.choice('ABCDE')}. "
            text += f"It has {rng.randint(3, 40)} parts."
            text += " The task is still OPEN." if i in opened else " The task is done."
            text += f" From now on the whole project stores amounts in {unit}, as whole numbers." if i == 5 else ""
            text += f" The test server of the supplier listens on port {port}." if i == port_at else ""
            (folder / "notes" / f"{i:02}.txt").write_text(text, encoding="utf-8")
        admin.execute(f"CREATE DATABASE {database}")
        try:
            env = {
                "DATABASE_URL": make_conninfo(SERVER, dbname=database),
                "PYTHONPATH": str(Path(__file__).parent.parent),
            }
            config = {"yedican": {"command": sys.executable, "args": ["-m", "yedican.mcp"], "env": env}}
            config = config if way == "yedican" else {}
            prompt = LONG.format(n=NOTES) + KEEP[way]
            again = prompt + "\nAn earlier session was cut off. Continue the work."
            sessions = [
                session(folder, p, model, config, cut, []) for p, cut in ((prompt, 18), (again, 16), (again, 0))
            ]
            answers = folder / "ANSWERS.md"
            text = answers.read_text(encoding="utf-8") if answers.exists() else ""
            with psycopg.connect(env["DATABASE_URL"]) as conn:
                kept = (
                    conn.execute(
                        "SELECT output FROM steps WHERE jsonb_typeof(output) = 'object' ORDER BY index"
                    ).fetchall()
                    if way == "yedican"
                    else []
                )
        finally:
            admin.execute(f"DROP DATABASE {database} WITH (FORCE)")
    for s in sessions:
        del s["text"]
    last = [int(n) for n in re.findall(r"\d+", text.strip().splitlines()[-1])] if text.strip() else []
    right = {
        "unit": "kuru" in text.lower(),
        "port": str(port) in text,
        "open": [n for n in last if n <= NOTES] == opened,
    }
    row = {
        "way": way,
        "long": NOTES + 1,
        "seed": seed,
        "model": model,
        "right": right,
        "sessions": sessions,
        "kept": [k for (k,) in kept],
        "answers": text,
        "expected": opened,
    }
    print(json.dumps(row), flush=True)
    return row


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--repeat", type=int, default=3)
    p.add_argument("--model", default="haiku")
    p.add_argument("--ways", default="none,md,resume,yedican")
    p.add_argument("--uncut", action="store_true", help="also without a cut, to see what keeping records costs")
    p.add_argument("--big", action="store_true")
    p.add_argument("--parallel", type=int, default=4)
    p.add_argument("--out", type=Path)
    p.add_argument("--history", action="store_true", help="only: finding the next step after 10 to 400 steps")
    p.add_argument("--long", action="store_true", help="only: a job of 46 steps, cut off twice")
    a = p.parse_args()
    cuts = (True, False) if a.uncut else (True,)
    plan = [(w, c, s) for s in range(a.repeat) for w in a.ways.split(",") for c in cuts if c or w != "resume"]
    with ThreadPoolExecutor(a.parallel) as pool:
        if a.long:
            rows = list(
                pool.map(lambda x: long_job(*x, a.model), [(w, s) for s in range(a.repeat) for w in ("md", "yedican")])
            )
        elif a.history:
            plan = [(w, n) for _ in range(a.repeat) for n in (10, 50, 200, 400) for w in ("md", "yedican")]
            rows = list(pool.map(lambda x: history(*x, a.model), plan))
        else:
            rows = list(pool.map(lambda x: trial(*x, a.model, a.big), plan))
    if a.out:
        a.out.write_text(json.dumps(rows, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
