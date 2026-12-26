# AI workflow

Which model did what, and who caught which mistake. Only things that really happened.

## 2026-12-22: review of the imported draft

The user supplied a draft that had never been run. Claude read it and ran throwaway probes against the
unmodified code on PostgreSQL 16 (Linux, Python 3.13). A plain two-step run succeeded with a gapless event log.
The probes confirmed the problems below. Fixes: see the next section.

| # | Problem | Observed |
|---|---|---|
| 1 | A step whose output cannot be stored (not JSON, `NaN`, a NUL character) kills the worker instead of failing | the handler ran 5 times in 5 claims, `failures` stayed 0, the run never ended |
| 2 | An error message with a NUL character kills the worker too | exception escaped, run left `running` |
| 3 | If the heartbeat fails while the lease is still valid, output of a handler that stopped early is accepted | the run `succeeded` with partial output |
| 4 | Cost is a binary float | three steps of 0.1 with a limit of 0.3 ended in `budget_exceeded` |
| 5 | Failed attempts cost nothing | 3 attempts of cost 5 under a limit of 5 ended `succeeded`, `cost_used` 5 |
| 6 | One dropped database connection ends the worker process | exception escaped `run_forever` |
| 7 | Approvals expire only when a worker is idle | still `waiting_approval` 0.8 s after expiry, until the worker was free |
| 8 | `Approval` does not match the contract | keys missing before the request, extra `timeout_s`, times in the server's zone instead of UTC |
| 9 | `timeout_s` is not checked | without it, `expires_at` is null and the approval never expires |
| 10 | Cancelling during the last step | the run is `cancelled` although every step succeeded |

Found by reading only, not reproduced:

- A step that kills its process (out of memory, for example) is retried forever, because `failures` counts only
  exceptions.
- A handler that hangs keeps its lease forever, and cancelling has no effect.

## 2026-12-22: phase 1, engine fixes

- The user approved two rules proposed by Claude: charge every attempt, and fail a run after 5 crashes in a row
  on one step.
- Claude wrote the tests first and ran the state machine tests on the draft: 16 of 37 failed, 21 passed. The lease
  and fencing tests were among those that passed.
- Claude then fixed problems 1 to 10 and the endless crash loop. A handler that hangs is still not limited; that
  belongs to the sandbox phase.
- Claude's first database launcher failed on Windows: PostgreSQL refuses to run for an administrator. CI caught it.
- While rereading its own fix, Claude found that a huge `timeout_s` still reached PostgreSQL and would crash workers.
  Amounts and timeouts now have an upper bound.
- Claude removed 12 guards one at a time in a copy of the engine (fencing token, lease expiry, row lock, budget and
  others). The tests failed for all 12.

## 2026-12-22: phase 1, crash test

- Claude wrote the crash test and ran it with 1,000 kills (numbers in the README): no violations.
- Claude then broke the engine in copies and ran the same test with seed 7 and a goal of 60 kills:

| What was broken | Violations |
|---|---|
| nothing (control) | 0 |
| stale workers may write: no fencing token, no lease check | 6 |
| state and event in separate transactions | 10 |
| the idempotency key changes with every attempt | 350 |
| the interrupted step is skipped on resume | 120 |
| claiming without a row lock | 7 |

- Claude's first version of the test failed in Windows CI: the log of a killed worker could not be deleted yet. The fix
  also compares process ids, to rule out that only a venv launcher was killed. They matched.
- A later Windows run failed once more: the test tried to freeze a worker that was just killing itself. CI caught it
  on a commit that changed only documentation, so one green run had not been enough evidence.
- The user asked Claude to merge the three pull requests, and Claude did.
- Going over phase 1 again, Claude found two gaps in its own tests: racing answers to an approval, and database
  connections lost at random moments. Both are tested now and showed no engine bug. Without the row lock, the
  racing test fails.
- The 1,000-kill test was repeated with connection cuts on Linux and Windows: no violations. The numbers in the README
  are from these runs.

## 2026-12-22: first version of the panel

- Gemini wrote the panel from the contract, with invented mock data, and said that it had run nothing.
- Claude ran it. The build and Gemini's 4 tests passed; type checking failed, and the chosen Next.js version had
  known critical vulnerabilities.
- Claude exported what the real engine records in 11 situations (`docs/examples/runs.json`) and replayed them through
  Gemini's reducer: 6 of 11 ended in a different state than the engine's. The invented data had the same mistakes, so
  Gemini's own tests could not show it.
- While exporting, Claude found that a run which failed for good was logged as a lost lease. Fixed, with a test.

## 2026-12-22: phase 2, sandbox

- Claude wrote the sandbox and its escape tests. All tests passed the first time, so Claude removed the protections one
  by one in copies. Two were not noticed (shared memory, log driver) and the file limits only by accident. Tests were
  added for all three.
- Claude added a time limit for steps outside the sandbox, the gap left open in phase 1.
- Gemini's list of sandbox checks had not arrived yet.

## 2026-12-22: the panel, second version and rewrite

- Gemini's second version reached the engine's final state in all 11 recordings, and type checking passed. Its mock
  finished a run right after an approval and skipped the remaining step, and it never reconnected after a lost connection.
- The user then ended Gemini's part and asked Claude to do the project alone, with a very good interface.
- Claude kept Gemini's reducer and types and rewrote the rest: the interface, the connection handling and the demo data,
  which now continues with recorded events only.
- Claude's own mistakes, found by running it: a timer in the demo client was never stopped and kept the tests from
  ending. In the browser, later events were too pale to read in replay, and a step forgot its last worker when that worker was
  lost, unlike the engine. The second one was in Gemini's reducer, and Claude had missed it because the comparison did
  not look at that field.
- The engine's error messages counted steps from 0 and the panel from 1. The messages now use the step's name.

## 2026-12-22: phase 3, API

- Claude wrote the API and its tests from the contract, without changing the contract.
- The tests found one mistake: JSON nested 20,000 levels deep was reported as "the database is not available".
- A mistake in a test of Claude's was found by rereading it: a query meant to cut the connections of one test database
  could have cut others too.
- One of Claude's tests passed for the wrong reason: the test client used a host name that the server refuses, so a
  foreign page seemed to be blocked from the stream whether it was or not. Claude noticed only because two new tests
  failed the same way. The test now also proves that the panel is let in.

## 2026-12-22: phase 3, agent

- Claude asked whether the agent should add steps while it runs or fill a fixed list, and recommended the first. The user
  agreed, which also approved the one change to the contract: the event `steps_added`.
- The crash test found a bug at once. Python loaded the worker module twice, as the program and as an import, so the
  worker did not recognise the "add these steps" result of a handler. The other tests run the worker inside the
  test process and could not see it.
- Claude then recorded a decision and its steps in two transactions, in a copy, to see the crash test fail. It did not:
  no random kill hit the moment in between. Workers now also die exactly there, and the test reports the broken copy.
- Claude removed 17 protections of the agent and its connection to the model one by one, and 7 more after the changes
  below. The tests noticed all of them.
- The replies of the model in the recorded example are written by Claude, and the example is named "scripted".
- The first real model, qwen3 with 1.7 billion parameters, showed that the engine carries on after a killed worker, but
  the agent never finished: the model wrote code for `pandas` and ignored the function that the tool asked for. Claude
  changed the tool to take a plain script, turned the model's thinking off and tried six small models on three tasks.
- The best of them, qwen3.5 with 4 billion parameters, was then given whole goals. It found two mistakes that no test had
  shown. It counted words itself and got 15 instead of 21, until the tool for reading files told it to count with Python.
  And it said that it had saved a file that its script had written in the sandbox, where it was lost. The result of a
  script now names the files that were not saved. In the next run the model read that and saved the file properly.
- With both changes, all six goals were answered correctly. They were the goals that had led to the changes, so Claude gave
  the unchanged agent five new ones, once each. Four were right. In the fifth, the script wrote the right words into a file
  and printed only how many there were, and the model saved three words that it had made up. The result of a script now
  contains the text of its files. That goal then worked, but the README keeps four of five.

## 2026-12-22: phase 4, the panel on the real API

- Claude connected the panel to the API without changing the contract. Four things had never shown with recorded runs:
  an output could appear as `null` until it was loaded, a list that nobody refreshed went out of date, a server that hung
  still looked "live", and in a long run the event numbers scrolled out of sight.
- The test that compares the panel's state with the database failed at first, by one millisecond in one field: an event
  is written slightly later than the row it is about. The test now compares whether a time is there, not its value.
- A mistake of Claude's, found by trying the new script twice at once: when the port was taken, the second script sent its
  example runs to the first one's API. It now writes them to its own database.
- Another one, found in a screenshot: the fixed rows of the run map covered the part that replay should fade out. No test
  would have noticed.
- In the end the real model from phase 3 got one goal while the panel followed it: add up 40 sales by region. The first
  worker was killed during its first decision, the second took over, Claude approved the file in the browser, and all four
  totals were right after 108 seconds.

## 2026-12-22: phase 5, Kubernetes and monitoring

- The crash test failed after Claude's first change: workers stalled for exactly 1, 2 or 3 seconds and lost their runs.
  Claude's first guesses were wrong. Watching the database during the test showed the reason: each new worker created the
  tables "if they do not exist", which locks them even if they do, and so ran into deadlocks with the others. The API had
  done the same at every start since phase 3, and no test had noticed. A program now looks first, and a test holds a lock
  while another one starts.
- Claude committed that fix before looking at the panel's tests, and one of them was red: on the run map, a run that had
  been handed over stayed with its first worker for ever.
- The first cluster test lost no run, but showed two other things. The dashboard counted no hand-overs, because Prometheus
  does not see what a new worker counts before the first visit. Lost workers are now counted in the database. And the rules
  for the network did nothing on Claude's machine, whose kernel lacks a module. The test now says so, and CI requires them.
- Alerts are tested with made-up series, not by waiting for them.

## 2026-12-22: phase 6, demo and measurements

- The user asked for the best version, one that can be shown to others. Claude looked at the panel as a stranger would: a
  table of runs named "success" and "failed", with the output "report done". It showed that the engine works, but not why
  anybody should care. The demo now starts with an agent that the visitor can kill.
- The page cannot kill a real process, so Claude recorded real kills, one for each step. A test for these recordings found
  a mistake in them: one step took a quarter of a second in the first run and less in the next, so the kill that was
  meant for it hit the step after it. The recorder now kills earlier in short steps, and stops if it hit another one.
- The numbers showed that an early crash saves nothing, and that starting over is then faster. The page and the README
  say so.
- The real model added up the sales correctly. Claude compared its four totals with those of a program.
- Pictures of the finished page showed what no test had noticed: a status text needed a second line, and everything below
  it jumped.

## 2026-12-23: the sessions of a coding assistant

- The user asked whether YediCan could keep the work of Claude Code, and why anybody would need that instead of a Markdown
  file. That question became the measurement.
- The first result was bad: records made uninterrupted work 45% more expensive, and a Markdown file was just as good.
  The cause was one extra request per step. After a change in the instructions it is 15%. The file got the same advice, so
  that the comparison stays fair, and it is still nearly as good for short work. The README says so.
- To check that each guard has a test, Claude removed the guards one by one. For one of them, giving up the lease when a
  session closes, no test failed. It has one now.

## 2026-12-23: long jobs and the website

- The user asked whether the last five results are enough in a job of 400 steps. They were not. Claude added decisions,
  summaries and a search. The user wanted the summaries to be adjustable, and that Claude asks how often.
- A repeated measurement got worse, not better: 235 instead of 196. The transcripts showed that a new session read two files
  again whose results it was not shown. The same gap had been there from the start. After the fix it was 184.
- The first test for narrow screens could not fail: a phone zooms out until everything fits. The picture showed a page that
  was too wide. The test now compares with the real width.

## 2026-12-26: a field that was ignored

- While trying the sentences for the README with the real Claude Code, Claude looked into the database and saw that a new
  interval for summaries had not been recorded. Haiku had guessed a field that does not exist, and YediCan had said nothing.
- The user asked for a fix. All measurements with YediCan were repeated afterwards. They changed by 1 to 3%, up and down.
