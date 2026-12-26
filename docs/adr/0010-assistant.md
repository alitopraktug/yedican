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

**Every word is paid for.** There are four tools, and a result has at most 1,000 characters. The first version made
Claude wait for the answer to each `finish_step`, which doubled the number of requests: work without an interruption
cost 45% more than without records. Now Claude is told to send it together with the first tool call of the next step,
and it is 13%.

**Guessed fields.** Haiku sometimes calls a tool without reading its description and guesses the fields. A wrong one was
ignored, and with it what the user had asked for: a new interval for summaries was recorded in 1 of 3 tries. Now a wrong
field is refused, with the right ones, and the first instructions name the fields of `finish_step`. After that it was 8 of 9.

**Long jobs.** At first a new session got only the last five results. In a job of hundreds of steps, a decision from the
beginning was lost, and even in short ones Claude did the work of the hidden steps again to be sure. Now it gets:

- all decisions (the last 30), which Claude marks when it finishes a step,
- one summary for every 5 to 100 steps, as the user chooses. The default grows with the job from 20 to 50,
- all results since the last summary, up to 8,000 characters,
- and a search over everything else.

A summary is never summarised again, because each time something would get lost. So the text grows with the job, but
slowly. The summary is not a request that Claude may forget: `finish_step` is refused without it. The refusal contains
the results in question, because the session may be a new one that has not seen them. What is stored is the output of a
step, so neither the tables nor the API changed.

**How it was measured.** `python -m tests.assistant_cost` runs the real Claude Code with 12 modules of Python's library,
or 24, each with one planted function that contradicts its docstring. They must be read one at a time, and the report
comes last, so nothing but the notes shows how far the work was. For the long job there are 45 notes to read in order,
and three sessions. The session is killed once it has opened 8 of 12 files, or 16 of 24. The file `PROGRESS.md` got the
same advice about sending two things together. Tokens are weighted as their prices are: writing to the cache 2, reading
from it 0.1, output 5. A plan's limit may count differently.

**Limits of the measurement.** Two models, one kind of task, few repetitions, and results that vary by 10 to 30%. It is
the best case for keeping records, because reading is expensive here and the notes are short; when finished code already
shows how far the work is, less is lost. `--resume` was tried within minutes. After hours the old conversation is no
longer in the cache and has to be written to it again: 39,000 tokens here for 12 files and 98,000 for 24. This was
calculated, not measured. The long histories were made up by a program, summaries included, and `PROGRESS.md` had one
line for each step there. A file that is cut short with care would cost less. All 24 answers were right. In an earlier
version of that test, Claude did not open the file in 2 of 9 cases.