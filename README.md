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
- **Works with Claude Code**: a new session [goes on](#keep-the-work-of-claude-code) after the last finished step.
- **Visible**: a [panel](docs/adr/0008-panel.md) follows runs live and replays them event by event.
- **Deployable**: the engine runs in [Kubernetes](docs/adr/0009-kubernetes.md) with Prometheus and Grafana. When a new
  version is installed, each worker finishes its step and hands its run over. The agent does not run there yet, because
  its sandbox needs Docker.

Python, FastAPI, PostgreSQL, Next.js and Kubernetes. *Yedi can* is Turkish for seven lives, which is how many a cat has
there. This is a portfolio project, see [how it compares](#how-it-compares) to the tools for real use.

**[Website](https://alitopraktug.github.io/yedican/)** ([Türkçe](https://alitopraktug.github.io/yedican/tr/)): kill an
agent in the browser, without installing anything.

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

**Use it with Claude Code**, so that a new session goes on where the last one stopped:
[below](#keep-the-work-of-claude-code).

**Give the agent your own goals**: it needs Docker and [Ollama](https://ollama.com), and
[agent.py](engine/yedican/agent.py) says how.

**Run it in Kubernetes**, on your computer, with Docker, [kind](https://kind.sigs.k8s.io) and kubectl:

```
python deploy/local.py up
```

The panel is then at http://localhost:8080 and Grafana at http://localhost:8082. `python deploy/local.py down` removes
everything.

## Keep the work of Claude Code

A session ends in the middle of the work: the limit is reached, the terminal is closed, the computer restarts. The next
one reads the same files and thinks the same thoughts again. With YediCan, Claude records each finished step, and a new
session asks one question to learn the goal, the decisions, the latest results and what to do now. After the
installation above, with Python and Node, tell Claude Code once:

```
claude mcp add yedican --scope user -- node C:/yedican/dev/assistant.mjs
```

Then say "plan this in YediCan" for a longer piece of work, and "continue" in a new session. Each project has one job at
a time. To watch it or to approve steps, start `python -m yedican.api` in `engine/`, with
`DATABASE_URL=postgresql://postgres@127.0.0.1:5439/postgres`, and the panel.

**Long jobs** can have up to 1,000 steps. For more than 20, Claude asks how many of them should share a summary. When
one is due, YediCan does not accept the next result without it. Decisions that later steps must follow are shown to
every new session, and older steps can be searched.

**Why not a Markdown file?** For short work, a file such as `PROGRESS.md` is nearly as good, and it needs no
installation. Claude Code had to find one wrong function in each of 12 files and was cut off after two thirds. This is
what the job cost in total, in thousands of tokens weighted by price, as the median of 5 repetitions (24 files and
Sonnet: 3):

| After the cut | 12 files | 24 longer files | 12 files, Sonnet |
|---|---|---|---|
| nothing was kept, start again | 280 | 893 | 249 |
| `claude --resume`, within minutes | 181 | 629 | 164 |
| `PROGRESS.md` | 217 | 588 | 161 |
| **YediCan** | **186** | **595** | **162** |

All 59 reports, those without a cut included, named every wrong function. Keeping records saved about a third, whichever
way. The difference comes with the length of the work, because a file grows and is read as a whole. This is what it cost
a new session to find the next step and a decision made in step 7:

| Finished steps | `PROGRESS.md` | YediCan |
|---|---|---|
| 10 | 5.6 | 5.8 |
| 50 | 10.8 | 6.4 |
| 200 | 31.4 | 12.1 |
| 400 | 58.4 | 15.0 |

A job of 46 steps in three sessions, whose end needed facts from the whole way there, cost 163 with YediCan and 196 with
the file. Both gave the right answers in all three repetitions.

YediCan also adds what a file does not have: only one session at a time holds the job, risky steps wait for a person,
and the panel shows everything. Claude is told to wait, but YediCan cannot stop it from acting on its own.

![Two sessions of Claude Code in the panel: the first was closed in step 2, the second went on, and step 4 waits for a person](docs/images/assistant.png)

What it does not do: work that is never interrupted gets 13% more expensive (203 instead of 179), because records cost
tokens too. An unfinished step is done again. A summary leaves things out, and Claude has to search for them. And
`--resume` is the better choice right after a crash if the work is short. The [method](docs/adr/0010-assistant.md) and
[all runs](docs/examples/assistant-cost.json) are here.

### Get the most out of it

**When does it pay off?** The longer the job and the more often it is cut off, the more it saves:

| Your work | Use | Why |
|---|---|---|
| Short, done in one session | nothing | Records cost 13% more and are never read |
| Short, cut off a minute ago | `claude --resume` | It cost about the same as YediCan in the test with 12 files, and needs no records |
| About 10 steps over a few sessions | either | A Markdown file and YediCan cost about the same |
| 50 steps or more | YediCan | Finding the place costs 41% less after 50 steps, 61% after 200 and 74% after 400 |
| Several sessions open, or risky steps | YediCan | One session holds the job, and a person can approve steps |

In the test with 12 files, records cost 24 thousand tokens when nothing went wrong, and saved 95 thousand after a cut. So
they pay off if about one job in five is cut off. That is calculated from one kind of task, so take it as a rough guide.

**How to plan a job.** Tell Claude what a step is, for example:

```
Plan this in YediCan: move the 60 modules in src/ to the new date type. One module per step, with its tests.
The last step is a run of all tests. Let me approve the step that changes the database.
```

Claude then asks how often to summarise. The step that changes the database waits until you approve it in the panel.

- **Make each step useful alone.** A step that is cut off is done again from its beginning. So a step should be small
  enough to repeat, but not so small that there is more to record than to do: one file, one module, one question.
- **Keep results short.** Later sessions read them again. One or two sentences are enough: what was done, where it is,
  what is still open. The limit is 1,000 characters.
- **Record decisions as decisions.** "Amounts are whole numbers of kuruş" belongs there, because every new session sees
  the last 30. "Module 12 is done" does not.
- **Choose how often to summarise.** 20 steps per summary keep more detail, 50 cost fewer tokens. Take 20 if later steps
  depend on earlier ones, and 50 if they are alike. To change it later, say "summarise every 50 steps from now on".
  Sonnet recorded that in 3 of 3 tries and Haiku in 8 of 9, so with a small model it is safer to choose at the start.
- **Ask for old steps instead of repeating them.** "Look up steps 21-40 in YediCan" or "what did we do about the login?"
  reads only the steps that fit. This works until the job is finished.
- **Close a session between two steps**, not in the middle of one. Then nothing is done again, and the next session can
  go on at once. After a crash it waits up to 15 seconds.
- **Keep `CLAUDE.md` for rules.** It says how to work in the project, YediCan says how far the job is. They work
  together, and progress notes no longer make `CLAUDE.md` longer.

**Where does the data go?** YediCan has no server and no account. It stores the goal, the steps and their results in a
database in its own folder and opens no connection except to that database, on your computer. But Claude Code sends what
it works on to Anthropic, with or without YediCan. If nothing may leave the computer, use the [built-in
agent](engine/yedican/agent.py), whose model runs locally. The database has no password and is not encrypted, so
programs on the same computer can read it: keep passwords and keys out of the results. [SECURITY.md](SECURITY.md) lists
the other limits.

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
[queue](docs/adr/0001-postgres-queue-with-leases.md) and [at-least-once steps](docs/adr/0002-at-least-once-steps.md).
The [API](docs/API.md) is HTTP and WebSocket.

The [working notes](docs/AI-WORKFLOW.md) say what went wrong in each phase and how it was found.

## How it compares

For coding assistants, as their own documentation described them in December 2026:

- [Beads](https://github.com/gastownhall/beads) is the closest and does more: a graph of tasks for several agents,
  synced between machines, with leases, gates for people and summaries of old tasks. Choose it for a team. There, a
  task of a dead agent returns when somebody runs `bd reclaim`; here the next session takes over by itself, and a long
  job cannot go on without its summaries.
- [claude-mem](https://github.com/thedotmack/claude-mem) lets a second agent take notes of everything, for later
  search. It needs no plan. YediCan uses no extra model, and knows which step is done and who holds the job.
- [Task Master](https://github.com/eyaltoledano/claude-task-master) turns a description of a product into tasks, with
  model calls of its own. YediCan leaves the plan to your assistant.

To run agents in production:

- [Temporal](https://temporal.io) is a mature durable execution platform with its own server, SDKs in several
  languages and workflow replay.
- [LangGraph](https://github.com/langchain-ai/langgraph) builds agents as graphs, with saved checkpoints and pauses
  for human approval.

YediCan does much less. A run is a list of steps, one after the other, and one database holds everything. There is no
login, so it only listens on your own computer. The point is that the whole engine is small enough to read, and that its
crash behaviour is tested by killing real processes.

---

Built by [Ali Toprak Tuğtekin](https://github.com/alitopraktug).

© 2026 Ali Toprak Tuğtekin. Released under the [MIT License](LICENSE).
