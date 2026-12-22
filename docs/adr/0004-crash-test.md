# 4. Crash test with real processes

**Problem.** Mocked crashes only test the moments we thought of.

**Options**

- Raise exceptions at chosen points: exact, but cleanup code still runs, which a killed process never gets.
- Formal model checking: strong on interleavings, but it checks a model, not this code.
- Kill real worker processes and check the databases afterwards.

**Choice.** The last one, with five kinds of failure and one that is none:

- a kill at any moment, aimed at workers that hold a run;
- a worker that kills itself right before the effect, or after the effect and before the record. The second is
  the dangerous window, and random kills alone would hit it too rarely;
- a worker that kills itself while it records a decision, right before the steps that follow from it are added
  ([ADR 7](0007-agent.md)). Without this, an engine that recorded the two apart passed the test;
- a freeze longer than the lease, so the worker comes back as a stale one;
- a cut of the worker's database connections, possibly in the middle of a commit;
- a request to stop, as for a new version. The worker has to hand its run over ([ADR 9](0009-kubernetes.md)), and nothing
  may run twice because of it.

The outside target is another database with its own connection. It logs every request and nothing in its
`effects` table prevents duplicates, so "asked twice, applied once" can be seen. The test fails if no worker died
in the dangerous window, none came back stale or no connection was cut: a clean result would prove nothing.

**Consequences**

- A seed repeats the plan, not the exact interleaving, which the operating system decides.
- A clean result is evidence, not proof. Exact interleavings are covered by the state machine tests.
- Worker processes die here, not PostgreSQL and not the machine.
