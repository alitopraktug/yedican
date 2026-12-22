# 3. Charge every attempt, limit crashes

**Problem.** In the draft, cost was added only on success, so failing attempts were free. Handler errors were
limited, but a step that killed its process (for example by running out of memory) was repeated forever.

**Budget options**

- Charge on success: the limit does not limit what is really used.
- Charge when an attempt starts.

**Choice.** Charge at the start, in the transaction that starts the step. A run can never start work it cannot
pay for. The price: a run with many retries reaches its limit sooner, even if an attempt did little.
`cost_used` is therefore the sum of cost × attempts. Amounts are `numeric`, because with floats
0.1 + 0.1 + 0.1 is more than 0.3.

**Crash options**

- One counter for errors and crashes: a few unlucky restarts would fail a healthy step.
- A separate counter of workers lost in a row on the same step, reset when the handler reports anything.

**Choice.** The separate counter, 5 by default, then the run fails with `worker_crash_limit`. We cannot tell a
crash from a long freeze or a lost connection, so those count too.
