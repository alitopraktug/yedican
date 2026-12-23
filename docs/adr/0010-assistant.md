# 10. The session of a coding assistant is a worker

**Problem.** Assistants such as Claude Code lose their work in the same way as the agents this engine was made for: the
session ends in the middle, and the next one starts again.

**Choice.** The assistant gets a program that speaks the Model Context Protocol ([mcp.py](../../engine/yedican/mcp.py))
and lives as long as the session. That program is a worker: it claims the run, renews the lease, and the assistant does
the steps. So the takeover, the numbers against late writers, approvals and the panel are the ones that exist already.

- *A skill, or a rule in CLAUDE.md, that asks for a progress file.* Nothing to install, and as cheap for short work. But
  two sessions can do the same step, and the file is read as a whole every time.
- *Tables of its own.* Simpler to write, but a second, untested version of the same rules.

**What had to change.** Runs now belong to a queue. Workers claim only from `workers`, and an assistant only from the
queue of its project folder. The API does not show queues, so its contract is the same.

**Differences to other workers.** Closing a session in the middle of a step is normal, so there is no limit for lost
workers. If a lease ran out while the computer slept and nobody else finished the step, its result is still accepted.

**Every word is paid for.** There are four tools, a result has at most 1,000 characters, and a new session gets the last
five. The first version made Claude wait for the answer to each `finish_step`, which doubled the number of requests: work
without an interruption cost 45% more than without records. Now Claude is told to send it together with the first tool
call of the next step, and it is 15%.

**How it was measured.** `python -m tests.assistant_cost` runs the real Claude Code with 12 modules of Python's library,
or 24, each with one planted function that contradicts its docstring. They must be read one at a time, and the report
comes last, so nothing but the notes shows how far the work was. The session is killed once it has opened 8 of 12 files,
or 16 of 24. The file `PROGRESS.md` got the same advice about sending two things
together. Tokens are weighted as their prices are: writing to the cache 2, reading from it 0.1, output 5. A plan's limit
may count differently.

**Limits of the measurement.** Two models, one kind of task, few repetitions, and results that vary by 10 to 30%. It is
the best case for keeping records, because reading is expensive here and the notes are short; when finished code already
shows how far the work is, less is lost. `--resume` was tried within minutes. After hours the old conversation is no
longer in the cache and has to be written to it again: 39,000 tokens here for 12 files and 98,000 for 24. This was
calculated, not measured. In the comparison of long histories, Claude answered 2 of 9 times without opening
`PROGRESS.md`, and wrongly; the table uses the median of the others. YediCan was right 9 of 9 times.
