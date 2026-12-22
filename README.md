# YediCan

A durable execution engine for AI agents. If a worker dies mid-run, another one continues from the last
recorded step.

**Status:** early development. The engine, a [Docker sandbox](docs/adr/0005-sandbox.md) for untrusted code, an
[HTTP and WebSocket API](docs/API.md), a small [agent](docs/adr/0007-agent.md) and a [panel](docs/adr/0008-panel.md)
exist. Do not use it yet.

![The run map: worker-a is lost during delete_files, worker-b runs that step again and finishes](docs/images/run-map.png)

The panel shows which worker held the run at every event, live or in replay.

## Try it

With Node 24, the panel alone shows runs that were recorded from the real engine, at http://localhost:3000/demo:

```
npm ci --prefix web
npm run dev --prefix web
```

With Python 3.14 as well, everything runs for real, without Docker or a model. On Windows:

```
py -m venv .venv
.venv\Scripts\python -m pip install -r engine/requirements-dev.txt
npm ci --prefix dev
cd engine
node ../dev/postgres.mjs ..\.venv\Scripts\python -m tests.play
```

On Linux, use `python3.14 -m venv .venv` and `.venv/bin/python` instead. Then open http://localhost:3000. A worker kills
itself in the middle of the sales report, another one takes over, and the run waits for your approval. The engine, the
processes and the crash are real; only the decisions of the agent are prepared.

To give the agent goals of your own, it needs Docker and [Ollama](https://ollama.com):
[agent.py](engine/yedican/agent.py) says how.

## How it compares

This is a portfolio project built to learn how durable execution works. For real use, choose an existing tool:

- [Temporal](https://temporal.io) is a mature durable execution platform with its own server, SDKs in several
  languages and workflow replay.
- [LangGraph](https://github.com/langchain-ai/langgraph) builds agents as graphs, with saved checkpoints and pauses
  for human approval.

YediCan does much less. A run is a list of steps, one after the other, kept in one PostgreSQL database. A step can add
more steps, which is how the agent works. Both tools above can do this too. The point is that the whole engine is small
enough to read, and that its crash behaviour is tested by killing real processes.

## With a real model

The agent worked on eleven small goals, such as "Add up the amounts in sales.csv for each region and save the totals as
report.md". The model was `qwen3.5:4b`, running locally in Ollama on 4 processor cores without a graphics card. In every
run the worker was killed while the model worked on its second decision, and another worker took over without repeating
the first decision.

| Goals | Right answers | Time per run |
|---|---|---|
| 6 that were used to improve the tools | 6 of 6 | 21 to 130 s |
| 5 new ones, tried once | 4 of 5 | 50 to 120 s |

In the wrong run, a script found the right words, but the model saved words it had made up. The cause is fixed and that
goal now works, but the table keeps the first result. This is a trial, not a benchmark: a model this small makes
mistakes, which is one reason why a person has to approve every file. What else went wrong: [notes on working with
AI](docs/AI-WORKFLOW.md). How the agent works and what it is not trusted with: [ADR 7](docs/adr/0007-agent.md).

## Crash test

Real worker processes are killed, frozen and cut off from the database while they run steps that change a separate
database. Then every run, event log and effect is checked. Two runs with a goal of 1,000 kills, 8 workers and seed
20261222:

| | Linux, 4 cores | Windows, GitHub Actions runner |
|---|---|---|
| Workers killed | 1,006 | 1,006 |
| ... of those after the effect, before it was recorded | 483 | 414 |
| Workers frozen past their lease | 114 | 153 |
| Database connections cut | 112 | 154 |
| Runs / steps | 1,112 / 4,416 | 894 / 3,599 |
| Effects requested again after a failure | 640 | 587 |
| Lost, repeated or wrongly recorded steps, repeated effects | 0 | 0 |
| Duration | 134 s | 181 s |

The table is from before steps could add steps. With that added, the same goal and seed on the same Linux machine:
1,029 workers killed, 159 of them while they recorded a decision, 898 of 3,390 steps added on the way, and again nothing
lost, repeated or wrongly recorded, in 137 s. This was not repeated on Windows yet; there, CI runs the test with 200 kills.

Steps run **at least once**. The effect happened once because the target honours the idempotency key; with a target
that ignores it, the same test finds repeated effects. How it works and what it does not cover:
[ADR 4](docs/adr/0004-crash-test.md).
