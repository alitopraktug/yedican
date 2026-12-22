# 2. Steps run at least once

**Problem.** A step changes an outside system, then the worker dies before recording it. Nobody can tell whether
the effect happened.

**Options**

- Record first, act later: a crash in between loses the effect (at most once).
- Act first, record later, and repeat after a crash: the effect can be requested twice (at least once).
- A transaction across both systems: most outside systems do not offer one.

**Choice.** At least once. Every step has an `idempotency_key` that is the same for all attempts. A target that
honours the key applies the effect once; with a target that ignores it, the effect can happen twice.

**Consequences.** We never claim exactly-once execution. The crash test must show both sides: that repeated
requests really happen, and that the effect is still applied once.
