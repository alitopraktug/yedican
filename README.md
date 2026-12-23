# YediCan

**AI agents that survive a crash.** YediCan records every step an agent takes. When the worker process or its machine
dies, another worker continues after the last finished step, instead of paying for everything again.

![An agent works, its worker is killed, and after a pause another worker continues with the step that was interrupted](docs/images/crash.gif)

<sub>Played 8 times faster from recordings: a local model did the work, and real processes were killed.</sub>

- **Durable**: steps, results and events are in PostgreSQL. A step that has finished never runs again.
- **Safe takeover**: a worker only borrows a run. If it dies, the others notice after about 15 seconds. If it was only frozen
  and comes back, its writes are refused.
- **Under control**: a run can wait for a person to approve a step, and it stops before it would exceed its budget.
- **Isolated**: Python code written by a model runs in a [Docker sandbox](docs/adr/0005-sandbox.md) without a network.
- **Visible**: a [panel](docs/adr/0008-panel.md) follows runs live and replays them event by event.
- **Deployable**: the engine runs in [Kubernetes](docs/adr/0009-kubernetes.md) with Prometheus and Grafana. When a new
  version is installed, each worker finishes its step and hands its run over. The agent does not run there yet, because
  its sandbox needs Docker.

Python, FastAPI, PostgreSQL, Next.js and Kubernetes. *Yedi can* is Turkish for seven lives, which is how many a cat has
there. This is a portfolio project, see [how it compares](#how-it-compares) to the tools for real use.

## Try it

**Kill an agent in the browser.** With Node 24, open http://localhost:3000/demo after:

```
npm ci --prefix web
npm run dev --prefix web
```

**Run everything for real**, without Docker or a model. With Python 3.14 as well, on Windows, while the panel runs:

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

**Give the agent your own goals**: it needs Docker and [Ollama](https://ollama.com), and
[agent.py](engine/yedican/agent.py) says how.

**Run it in Kubernetes**, on your computer, with Docker, [kind](https://kind.sigs.k8s.io) and kubectl:

```
python deploy/local.py up
```

The panel is then at http://localhost:8080 and Grafana at http://localhost:8082. `python deploy/local.py down` removes
everything.

## What a crash costs

The model `qwen3.5:4b`, on 4 processor cores without a graphics card, added up a file of sales and saved a report. The
run has seven steps and takes 1:50 minutes. It was repeated with the worker killed once in each step:

| Killed while | Steps kept | Tokens not repeated | Finished after | Starting over would take |
|---|---|---|---|---|
| the model asks for the file | 0 | 0 | 2:15 | 2:05 |
| reading the file | 1 | 657 | 2:03 | 2:07 |
| the model writes a script | 2 | 657 | 2:38 | 2:41 |
| running the script | 3 | 1,764 | 2:04 | 2:47 |
| the model writes the report | 4 | 1,764 | 2:18 | 3:03 |
| saving the report | 5 | 3,075 | 2:05 | 3:11 |
| the model answers | 6 | 3,075 | 2:30 | 3:36 |

An early crash gains nothing: in the first step, starting over is even 10 seconds faster, because the others wait until
the dead worker's lease ends. The later the crash, the more is saved. The model's replies were recorded once and played
back with their real times, so that the rows can be compared. The last column is calculated: the time until the crash
plus one whole run, as if somebody noticed at once.

## Crash test

Real worker processes are killed, frozen, asked to stop and cut off from the database while they run steps that change a
separate database. Then every run, event log and effect is checked. With a goal of 1,000 kills, 8 workers and seed
20261222:

| | Linux, 4 cores | Linux, GitHub runner | Windows, GitHub runner |
|---|---|---|---|
| Worker processes killed | 1,012 | 1,012 | 1,022 |
| ... after the effect of a step, before it was recorded | 438 | 396 | 276 |
| ... while they recorded a decision and its new steps | 88 | 79 | 55 |
| Workers frozen past their lease | 85 | 103 | 191 |
| Database connections cut | 90 | 112 | 196 |
| Workers asked to stop | 75 | 89 | 0 |
| Runs / steps | 611 / 3,474 | 601 / 3,298 | 364 / 2,041 |
| Effects requested again after a failure | 740 | 735 | 549 |
| Lost, repeated or wrongly recorded steps, repeated effects | **0** | **0** | **0** |
| Duration | 125 s | 158 s | 312 s |

Windows has no way to ask a process politely to stop, so that part only runs on Linux.

Steps run **at least once**. The effect happened once because the target honours the idempotency key; with a target
that ignores it, the same test finds repeated effects. How it works and what it does not cover:
[ADR 4](docs/adr/0004-crash-test.md). To repeat it: *Actions > Crash test > Run workflow*, or
`python -m tests.crash --kills 1000 --seed 20261222` in `engine/` with the database running.

In Kubernetes, CI does the same with a whole cluster for every pull request: it kills workers, an API and the database
and replaces all workers by a new version, while runs go on. Then no run may be missing anything, and Prometheus has to
report the same numbers as the database ([ADR 9](docs/adr/0009-kubernetes.md)).

## With a real model

The agent worked on eleven small goals, such as "Add up the amounts in sales.csv for each region and save the totals as
report.md", with the same model on the same machine. In every run the worker was killed while the model worked on its
second decision, and another worker took over without repeating the first decision.

| Goals | Right answers | Time per run |
|---|---|---|
| 6 that were used to improve the tools | 6 of 6 | 21 to 130 s |
| 5 new ones, tried once | 4 of 5 | 50 to 120 s |

In the wrong run, a script found the right words, but the model saved words it had made up. The cause is fixed and that
goal now works, but the table keeps the first result. This is a trial, not a benchmark: a model this small makes
mistakes, which is one reason why a person has to approve every file.

## How it works

![The run map: worker-a is lost during pay_refund, worker-b runs that step again and finishes](docs/images/run-map.png)

A run is a list of steps. Workers take runs from a queue, which is a table in PostgreSQL. Three rules carry the rest:

1. **One transaction per change.** A step's result, the new state and its event are written together, or not at all.
2. **A lease with a number.** A worker holds a run for 15 seconds and renews that while it lives. Each takeover raises a
   number, and a worker with an old number can write nothing.
3. **One key per step.** An interrupted step runs again with the same idempotency key, so a payment service can see that
   it is the same payment.

The decisions and their reasons are in [docs/adr](docs/adr), starting with the
[queue](docs/adr/0001-postgres-queue-with-leases.md) and [at-least-once steps](docs/adr/0002-at-least-once-steps.md). The
[API](docs/API.md) is HTTP and WebSocket.

The [working notes](docs/AI-WORKFLOW.md) say what went wrong in each phase and how it was found.

## How it compares

For real use, choose an existing tool:

- [Temporal](https://temporal.io) is a mature durable execution platform with its own server, SDKs in several
  languages and workflow replay.
- [LangGraph](https://github.com/langchain-ai/langgraph) builds agents as graphs, with saved checkpoints and pauses
  for human approval.

YediCan does much less. A run is a list of steps, one after the other, and one database holds everything. There is no
login, so it only listens on your own computer. The point is that the whole engine is small enough to read, and that its
crash behaviour is tested by killing real processes.

---

Built by [Ali Toprak Tuğtekin](https://github.com/alitopraktug).

© 2026 Ali Toprak Tuğtekin. All rights reserved. The code is shared for portfolio review.
