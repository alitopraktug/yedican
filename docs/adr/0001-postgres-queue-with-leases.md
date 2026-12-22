# 1. PostgreSQL queue with leases and fencing

**Problem.** A worker can die, or freeze and come back, at any instruction. Another worker must take over, and
the old one must not write any more.

**Options**

- A message broker plus a database: two systems that can disagree, and more to run.
- Holding a row lock or advisory lock for the whole run: simple, but ties up a connection and a transaction for
  as long as the run takes, and a frozen worker with a live connection blocks the run.
- A lease row in PostgreSQL.

**Choice.** One `runs` table is both queue and state. Workers claim with `FOR UPDATE SKIP LOCKED` and hold a
lease that a heartbeat renews. Every claim increases `attempt`, which is the fencing token: each write locks the
run row and checks token and expiry, in the same transaction as the change and its event.

**Consequences**

- After a crash the run waits until the lease runs out (15 s by default). A shorter lease recovers faster but
  turns more short pauses into lost work.
- The database clock decides. The worker also keeps its own deadline, measured from before the request, so it
  stops trusting its lease no later than the database does. A handler's output is dropped if that deadline passed.
- Fencing protects our database only. A frozen worker can still call an outside system: see ADR 2.
