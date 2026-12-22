# YediCan

A durable execution engine for AI agents. If a worker dies mid-run, another one continues from the last
recorded step.

**Status:** early development. Only the engine exists. Do not use it yet.

## Crash test

Real worker processes are killed and frozen while they run steps that change a separate database. Then every run,
event log and effect is checked. One run on Linux (4 cores, Python 3.14, PostgreSQL 17, 8 workers, seed 20261222):

| | |
|---|---|
| Workers killed | 1,011 |
| ... of those after the effect, before it was recorded | 432 |
| Workers frozen past their lease | 82 |
| Runs / steps | 943 / 3,726 |
| Effects requested again after a failure | 559 |
| Lost, repeated or wrongly recorded steps, repeated effects | 0 |
| Duration | 124 s |

Steps run **at least once**. The effect happened once because the target honours the idempotency key; with a target
that ignores it, the same test finds repeated effects. How it works and what it does not cover:
[ADR 4](docs/adr/0004-crash-test.md).
