# YediCan

Durable execution engine for AI agents. If a worker dies mid-run, another one continues from the last
recorded step. Depth and measured evidence matter more than features. Budget is zero: no paid services or APIs.

Speak Turkish with the user, in plain words. Code, commits and repository docs are in English.

## Status

All six phases are built. The sandbox has not been tried on Windows yet. The agent does not run in Kubernetes, because its
sandbox needs Docker.

Phases: 1 engine and crash test, 2 sandbox, 3 FastAPI + WebSocket + agent, 4 panel on the real API and
replay, 5 Kubernetes and monitoring, 6 measurements, demo and README.

## Commands

Run from the repository root, on Windows with Python 3.14 (`py`) and Node 24. Everything except the sandbox and the
cluster must work without Docker. Sandbox tests are skipped without it, and need `docker pull` once for the image pinned
in `yedican/sandbox.py`. Set `REQUIRE_SANDBOX=1` to fail instead of skip.

```
py -m venv .venv
.venv\Scripts\python -m pip install -r engine/requirements-dev.txt
npm ci --prefix dev

node dev/postgres.mjs                                             # database on port 5439 until Ctrl+C
.venv\Scripts\python -m pytest engine                             # tests, while the database runs
node dev/postgres.mjs .venv\Scripts\python -m pytest engine       # both in one command
.venv\Scripts\ruff check engine

cd engine                                                         # with the database running and DATABASE_URL set
..\.venv\Scripts\python -m yedican.api                             # http://127.0.0.1:8000
..\.venv\Scripts\python -m yedican.worker yedican.sandbox:HANDLERS
..\.venv\Scripts\python -m yedican.worker yedican.agent:HANDLERS     # needs Ollama; docstring of agent.py: how to start a run
..\.venv\Scripts\python -m tests.assistant_cost --repeat 1       # real Claude Code with and without YediCan: uses your plan
..\.venv\Scripts\python -m tests.play                             # API, workers that die and example runs for the panel

cd engine                                                         # the long crash test, database running
..\.venv\Scripts\python -m tests.crash --kills 1000
..\.venv\Scripts\python -m tests.export_examples                 # rewrite docs/examples/runs.json after an engine change
..\.venv\Scripts\python -m tests.record_rescue                   # rewrite rescue.json: needs Ollama and Docker

.venv\Scripts\python deploy/local.py up                          # everything in Kubernetes: Docker, kind and kubectl
cd engine                                                         # then kill pods while runs go on, and check them
..\.venv\Scripts\python -m tests.cluster
```

Tests create their own databases and drop them. The crash test prints its seed; `CRASH_SEED` (pytest) or `--seed`
repeats the plan. If the long version finds a violation, it keeps its databases and prints their names. CI runs the same commands on Ubuntu and Windows.

## Architecture rules

- A session of a coding assistant is a worker too (`mcp.py`). Runs belong to a queue: never claim across queues.
  Every word that `mcp.py` returns costs tokens: after a change there, run `tests.assistant_cost` again.
- PostgreSQL is the queue (`FOR UPDATE SKIP LOCKED`) and the only source of truth.
- A run is owned through a lease. `runs.attempt` is the fencing token: every worker write locks the run row
  and checks it.
- A state change and its event go in the same transaction. `seq` has no gaps within a run.
- Lock order: run, then step.
- Lease and expiry decisions use the database clock, never the worker's.
- A run waiting for approval holds no lease.
- Untrusted code runs only in `yedican/sandbox.py`. Every protection there has a test that fails without it.
- A program that starts must not lock the tables: `create_schema` looks first and creates only what is missing.
- A worker that is asked to stop finishes its step and hands the run over. That is not a lost worker.
- Numbers that must be right come from the database, not from counters in memory (`metrics.py`).
- The API only reads (`views.py`) and calls `store.py`. It has no login, so it listens on this computer and refuses
  foreign web pages (`Guard` in `api.py`).
- Use psycopg in threads, not its async mode: that does not work with uvicorn on Windows.
- A step may add steps to the end of its run. They are recorded in the same transaction as its output, never apart.
- The model is not trusted: tools, arguments, file names and approvals are checked in `agent.py`. Tests use a scripted
  model; no test may need Ollama.
- Cost is charged when an attempt starts, never on success.
- Steps run **at least once**. An effect happens once only if the target honours `idempotency_key`.
  Never claim "exactly-once execution".

## The panel

`web/` is a Next.js app. `/` shows the runs of the API (`YEDICAN_API_URL`, by default http://127.0.0.1:8000). `/demo` is
the public start page with the crash experiment, and `/demo/runs` plays back `docs/examples/runs.json`. Pages and
components are shared: they only know the calls in `lib/client.ts`, which are those of `docs/API.md`, and get their
client from `usePanel()`.

```
npm ci --prefix web
npm run dev --prefix web                # http://localhost:3000
npm run typecheck --prefix web
npm test --prefix web                   # logic
npm run build --prefix web
npm run e2e --prefix web                # /demo in a browser, after a build; once before: npx playwright install chromium
npm run e2e:live --prefix web           # the same with the real API, workers and database, started by the test
```

- `web/lib/runs.json` and `rescue.json` are copies of those in `docs/examples/`. Copy them again after an export; tests
  compare them.
- `YEDICAN_SITE=https://…` builds the public site as plain files in `out/`; `npm run e2e:site --prefix web` tests it, and
  `site.yml` publishes it on GitHub Pages. Files ending in `.live.tsx` are only in the panel, `.site.tsx` only on the site.
- The start page exists in English and Turkish: change both texts in `components/landing.tsx`.
- Colour means a worker or a state, nothing else. A state always has an icon and a word too.
- Everything from a run is untrusted text. Never render it as HTML.

## Who does what

- Claude builds everything, the panel included. Gemini wrote the first two versions of the panel and is no longer used.
- `docs/examples/runs.json` is recorded from the real engine. The panel must reach the same final states.
- `docs/API.md` is the contract. Ask the user before changing it.

## Workflow

- One branch and one pull request per piece of work. The user merges.
- Each pull request says what changed, how it was verified and what is missing.
- Important decisions go in `docs/adr/`: options, choice, reason. Keep them short.
- Keep `docs/AI-WORKFLOW.md` current, with only what really happened.
- Prefer the simple solution. Add no feature that was not asked for.

## Done means

- Tests pass on a real PostgreSQL and CI is green.
- A new guard has a test that was seen to fail without it.
- Randomised tests print their seed.
- Every number in the docs was measured. Bad results are reported too.
